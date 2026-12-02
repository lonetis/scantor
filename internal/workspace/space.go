package workspace

import (
	"path"
	"strings"
)

// Spaces (docs/editor.md §9, docs/data-model.md §2.2): every workspace belongs to a space, the personal
// space of one user or a group space. In the scantor-workspaces volume a personal workspace is the
// directory <userId>, a group workspace groups/<groupId>; group ids and user ids are both uuids, so the
// groups/ parent keeps the two kinds apart (a user purge never reaches a group workspace).

// GroupsDir is the directory of the group workspaces at the root of the scantor-workspaces volume.
const GroupsDir = "groups"

// SpaceKind is the kind of a space: a user's personal space or a group space.
type SpaceKind string

// Space kinds, as the orchestrator names them in --from and --to (`user:<uuid>`, `group:<uuid>`).
const (
	SpaceUser  SpaceKind = "user"
	SpaceGroup SpaceKind = "group"
)

// Space is the workspace of one space.
type Space struct {
	Kind SpaceKind
	ID   string
}

// UserSpace is the personal space of a user.
func UserSpace(userID string) Space { return Space{Kind: SpaceUser, ID: userID} }

// GroupSpace is the space of a group.
func GroupSpace(groupID string) Space { return Space{Kind: SpaceGroup, ID: groupID} }

// ParseSpace parses the `<kind>:<uuid>` form of a space (`user:<uuid>` or `group:<uuid>`) and validates
// both parts.
func ParseSpace(s string) (Space, error) {
	kind, id, ok := strings.Cut(s, ":")
	if !ok {
		return Space{}, invalidArgument("invalid space %q: use user:<uuid> or group:<uuid>", printable(s))
	}
	space := Space{Kind: SpaceKind(kind), ID: id}
	if err := space.Validate(); err != nil {
		return Space{}, err
	}
	return space, nil
}

// Validate checks the kind and the id of the space.
func (s Space) Validate() error {
	switch s.Kind {
	case SpaceUser:
		return ValidateUserID(s.ID)
	case SpaceGroup:
		return ValidateGroupID(s.ID)
	}
	return invalidArgument("invalid space kind %q: use user or group", printable(string(s.Kind)))
}

// Subpath is the space's workspace directory in the scantor-workspaces volume: <userId> or
// groups/<groupId>. The orchestrator mounts the same subpath for helpers and editors.
func (s Space) Subpath() string {
	if s.Kind == SpaceGroup {
		return path.Join(GroupsDir, s.ID)
	}
	return s.ID
}

// String is the `<kind>:<id>` form ParseSpace accepts.
func (s Space) String() string { return string(s.Kind) + ":" + s.ID }
