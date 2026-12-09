package node

import (
	"bytes"
	"context"
	"fmt"
	"log/slog"
	"time"

	"github.com/moby/moby/api/pkg/stdcopy"
	dcontainer "github.com/moby/moby/api/types/container"
	"github.com/moby/moby/client"

	"github.com/lonetis/scantor/internal/container"
)

// oneShot runs a one-shot helper container of the daemon (the netpol helper, the node resolver's probe)
// like `docker run --rm`: the container has the fixed name of its kind for this node, runs once, and its
// output is the result. A container of that name left behind by an interrupted run is removed first; a
// foreign container of that name is never touched.
type oneShot struct {
	docker  client.APIClient
	kind    container.Kind
	nodeID  string
	timeout time.Duration
	// what names the container in errors ("netpol helper").
	what string
	// stdin, when not nil, is the container's standard input: attached before the start, written after it
	// and then half-closed. The container must be created with OpenStdin, StdinOnce and AttachStdin.
	stdin []byte
	// log receives a failed write of stdin (debug); nil: not logged.
	log *slog.Logger
}

// run creates the container with create (which receives the name), starts it, waits at most timeout for
// it to exit and returns its standard output and error. The container is removed in every case, also
// after ctx was cancelled (shutdown).
func (o oneShot) run(ctx context.Context, create func(ctx context.Context, name string) (string, error)) (stdout, stderr string, err error) {
	name := container.Name(o.kind, o.nodeID)
	if err := o.removeLeftover(ctx, name); err != nil {
		return "", "", err
	}
	id, err := create(ctx, name)
	if err != nil {
		return "", "", fmt.Errorf("create %s: %w", o.what, err)
	}
	defer func() {
		rmCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 30*time.Second)
		defer cancel()
		_, _ = o.docker.ContainerRemove(rmCtx, id, client.ContainerRemoveOptions{Force: true, RemoveVolumes: true})
	}()
	ctx, cancel := context.WithTimeout(ctx, o.timeout)
	defer cancel()
	var attached *client.HijackedResponse
	if o.stdin != nil {
		res, err := o.docker.ContainerAttach(ctx, id, client.ContainerAttachOptions{Stream: true, Stdin: true})
		if err != nil {
			return "", "", fmt.Errorf("attach to %s: %w", o.what, err)
		}
		// Closed only after the wait: closing the connection right after writing could end the stream
		// before the engine passed everything on to the container.
		defer res.Close()
		attached = &res.HijackedResponse
	}
	wait := o.docker.ContainerWait(ctx, id, client.ContainerWaitOptions{Condition: dcontainer.WaitConditionNextExit})
	if _, err := o.docker.ContainerStart(ctx, id, client.ContainerStartOptions{}); err != nil {
		return "", "", fmt.Errorf("start %s: %w", o.what, err)
	}
	var written <-chan error
	if attached != nil {
		written = o.writeStdin(attached)
	}
	for exited := false; !exited; {
		select {
		case <-ctx.Done():
			return "", "", fmt.Errorf("%s: %w", o.what, ctx.Err())
		case err := <-wait.Error:
			return "", "", fmt.Errorf("wait for %s: %w", o.what, err)
		case <-wait.Result:
			exited = true
		case err := <-written:
			// Only logged: a container that exited early fails the write too, and its result line decides.
			written = nil
			if err != nil && o.log != nil {
				o.log.Debug("the input of the "+o.what+" was not written completely", "err", err)
			}
		}
	}
	return o.output(ctx, id)
}

// writeStdin writes o.stdin to the attached connection in the background and half-closes it, so the
// container sees EOF. The write deadline bounds a write the container never reads; the connection, closed
// after the wait, ends it at the latest. CloseWrite may be a silent no-op on a connection that cannot
// half-close, which is why the helper decodes exactly one JSON value instead of reading to EOF.
func (o oneShot) writeStdin(h *client.HijackedResponse) <-chan error {
	done := make(chan error, 1)
	go func() {
		if err := h.Conn.SetWriteDeadline(time.Now().Add(o.timeout)); err != nil {
			done <- fmt.Errorf("set the write deadline: %w", err)
			return
		}
		if _, err := h.Conn.Write(o.stdin); err != nil {
			done <- err
			return
		}
		done <- h.CloseWrite()
	}()
	return done
}

// removeLeftover removes a container of this kind and node left behind by an interrupted run. A foreign
// container with that name is never touched.
func (o oneShot) removeLeftover(ctx context.Context, name string) error {
	res, err := o.docker.ContainerInspect(ctx, name, client.ContainerInspectOptions{})
	if err != nil {
		if container.IsNotFound(err) {
			return nil
		}
		return fmt.Errorf("inspect %s: %w", name, err)
	}
	labels := map[string]string{}
	if res.Container.Config != nil {
		labels = res.Container.Config.Labels
	}
	if !container.IsManaged(o.kind, res.Container.Name, labels) || labels[container.LabelNode] != o.nodeID {
		return fmt.Errorf("a foreign container named %s exists; the %s is skipped", name, o.what)
	}
	if _, err := o.docker.ContainerRemove(ctx, res.Container.ID, client.ContainerRemoveOptions{Force: true, RemoveVolumes: true}); err != nil && !container.IsNotFound(err) {
		return fmt.Errorf("remove leftover %s: %w", name, err)
	}
	return nil
}

func (o oneShot) output(ctx context.Context, id string) (stdout, stderr string, err error) {
	rc, err := o.docker.ContainerLogs(ctx, id, client.ContainerLogsOptions{ShowStdout: true, ShowStderr: true})
	if err != nil {
		return "", "", fmt.Errorf("%s output: %w", o.what, err)
	}
	defer rc.Close()
	var out, errOut bytes.Buffer
	if _, err := stdcopy.StdCopy(&out, &errOut, rc); err != nil {
		return "", "", fmt.Errorf("%s output: %w", o.what, err)
	}
	return out.String(), errOut.String(), nil
}
