package api

import (
	"context"
	"net/http"
	"net/url"
)

// Group, move and user-lookup methods of the user API (docs/api.md, tags `groups` and `users` and the move
// routes of the spaced resources). A group is addressed by its id or its name.

func groupPath(group string) string { return "/api/groups/" + PathSegment(group) }

// ListGroups calls listGroups: the caller's groups (admins: every group, also those being deleted).
func (c *Client) ListGroups(ctx context.Context, query ListGroupsQuery) (*Page[GroupSummary], error) {
	q := pageValues(query.PageQuery)
	setIf(q, "userId", query.UserID)
	setIf(q, "q", query.Q)
	var out Page[GroupSummary]
	return &out, c.getJSON(ctx, "/api/groups", q, &out)
}

// GetGroup calls getGroup.
func (c *Client) GetGroup(ctx context.Context, group string) (*Group, error) {
	var out Group
	return &out, c.getJSON(ctx, groupPath(group), nil, &out)
}

// CreateGroup calls createGroup (admins).
func (c *Client) CreateGroup(ctx context.Context, body CreateGroup) (*Group, error) {
	var out Group
	return &out, c.postJSON(ctx, "/api/groups", nil, body, &out, 0)
}

// UpdateGroup calls updateGroup (admins).
func (c *Client) UpdateGroup(ctx context.Context, group string, body UpdateGroup) (*Group, error) {
	var out Group
	return &out, c.userCall(ctx, http.MethodPatch, groupPath(group), nil, body, &out, 0)
}

// DeleteGroup calls deleteGroup (admins) and returns its groupDelete job. A group whose space still holds
// resources answers 409 groupInUse with GroupInUseDetails.
func (c *Client) DeleteGroup(ctx context.Context, group string) (*JobRef, error) {
	var out struct {
		Job JobRef `json:"job"`
	}
	err := c.userCall(ctx, http.MethodDelete, groupPath(group), nil, nil, &out, 0)
	return &out.Job, err
}

// AddGroupMember calls addGroupMember (admins, idempotent) and returns the group.
func (c *Client) AddGroupMember(ctx context.Context, group, userID string) (*Group, error) {
	var out Group
	return &out, c.userCall(ctx, http.MethodPut, groupPath(group)+"/members/"+PathSegment(userID), nil, nil, &out, 0)
}

// RemoveGroupMember calls removeGroupMember (admins, idempotent).
func (c *Client) RemoveGroupMember(ctx context.Context, group, userID string) error {
	return c.userCall(ctx, http.MethodDelete, groupPath(group)+"/members/"+PathSegment(userID), nil, nil, nil, 0)
}

// ── moves ────────────────────────────────────────────────────────────────────

// MoveTask calls moveTask: the task, its folder and everything derived from it move into the target
// space. A task already there is returned unchanged.
func (c *Client) MoveTask(ctx context.Context, task string, target MoveTarget) (*Task, error) {
	var out Task
	return &out, c.userCall(ctx, http.MethodPost, "/api/tasks/"+PathSegment(task)+"/move", nil, target, &out, helperCallTimeout)
}

// MoveScript calls moveScript.
func (c *Client) MoveScript(ctx context.Context, script string, target MoveTarget) (*Script, error) {
	var out Script
	return &out, c.userCall(ctx, http.MethodPost, scriptPath(script)+"/move", nil, target, &out, helperCallTimeout)
}

// MoveScan calls moveScan.
func (c *Client) MoveScan(ctx context.Context, scanID string, target MoveTarget) (*Scan, error) {
	var out Scan
	return &out, c.postJSON(ctx, "/api/scans/"+PathSegment(scanID)+"/move", nil, target, &out, 0)
}

// MoveUpload calls moveUpload.
func (c *Client) MoveUpload(ctx context.Context, uploadID string, target MoveTarget) (*Upload, error) {
	var out Upload
	return &out, c.postJSON(ctx, "/api/uploads/"+PathSegment(uploadID)+"/move", nil, target, &out, 0)
}

// MoveCredential calls moveCredential.
func (c *Client) MoveCredential(ctx context.Context, credentialID string, target MoveTarget) (*GitCredential, error) {
	var out GitCredential
	return &out, c.postJSON(ctx, "/api/credentials/"+PathSegment(credentialID)+"/move", nil, target, &out, 0)
}

// ── users (admins) ───────────────────────────────────────────────────────────

// ListUsersQuery holds the parameters of listUsers; Q is a case-insensitive substring of the email or
// the name.
type ListUsersQuery struct {
	PageQuery
	Q string
}

// ListUsers calls listUsers (admins).
func (c *Client) ListUsers(ctx context.Context, query ListUsersQuery) (*Page[User], error) {
	q := pageValues(query.PageQuery)
	setIf(q, "q", query.Q)
	var out Page[User]
	return &out, c.getJSON(ctx, "/api/users", q, &out)
}

// ── git credentials ──────────────────────────────────────────────────────────

// CreateCredential is the body of createCredential: an HTTPS token sent as Basic auth (Username, default
// x-access-token) to exactly Host. Group selects the space (id or name; empty: the personal space).
type CreateCredential struct {
	Kind     string `json:"kind"`
	Name     string `json:"name"`
	Host     string `json:"host"`
	Username string `json:"username,omitempty"`
	Token    string `json:"token"` //nolint:gosec // the write-only secret of the request body
	Group    string `json:"group,omitempty"`
}

// CredentialKindGitToken is the only credential kind.
const CredentialKindGitToken = "gitToken"

// ListCredentials calls listCredentials: the credentials of one space, the caller's personal space when
// group is empty.
func (c *Client) ListCredentials(ctx context.Context, group string) ([]GitCredential, error) {
	q := url.Values{}
	setIf(q, "group", group)
	var out List[GitCredential]
	return out.Items, c.getJSON(ctx, "/api/credentials", q, &out)
}

// CreateCredential calls createCredential.
func (c *Client) CreateCredential(ctx context.Context, body CreateCredential) (*GitCredential, error) {
	var out GitCredential
	return &out, c.postJSON(ctx, "/api/credentials", nil, body, &out, 0)
}

// DeleteCredential calls deleteCredential.
func (c *Client) DeleteCredential(ctx context.Context, credentialID string) error {
	return c.userCall(ctx, http.MethodDelete, "/api/credentials/"+PathSegment(credentialID), nil, nil, nil, 0)
}
