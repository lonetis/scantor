package api

import (
	"encoding/json"
	"net/url"
	"strings"
)

// Groups and spaces (docs/api.md §2, tag `groups`). A group is an admin-managed set of users that share a
// space; its tasks and scripts are addressed by their qualified name <group>/<name> (team-a/echo, and
// team-a/echo@3 for a revision). A bare name always means the caller's personal space.

// QualifiedNameSeparator separates the group from the name in a qualified name.
const QualifiedNameSeparator = "/"

// GroupRef is a group addressed by its id and its immutable name.
type GroupRef struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

// SpaceFields are the space fields of every resource that lives in a space (tasks, revisions, test runs,
// bundles, scans, exports, uploads, credentials, scripts, script runs, jobs): GroupID and Group for a
// group space, OwnerID (the user whose personal space holds it) otherwise. The UserID of these
// representations is the creator. The fields are never omitted, so a null round-trips in JSON output.
type SpaceFields struct {
	GroupID *string   `json:"groupId"`
	Group   *GroupRef `json:"group"`
	OwnerID *string   `json:"ownerId"`
}

// InGroup reports whether the resource lives in a group space.
func (s SpaceFields) InGroup() bool { return s.Group != nil }

// GroupName returns the name of the resource's group, or "" for a personal resource.
func (s SpaceFields) GroupName() string {
	if s.Group == nil {
		return ""
	}
	return s.Group.Name
}

// Qualify returns the qualified name of a task or script of this space: <group>/<name> in a group
// space, the bare name in a personal one.
func (s SpaceFields) Qualify(name string) string { return QualifiedName(s.GroupName(), name) }

// QualifiedName returns <group>/<name>, or name when group is empty.
func QualifiedName(group, name string) string {
	if group == "" {
		return name
	}
	return group + QualifiedNameSeparator + name
}

// SplitQualifiedName splits <group>/<name> at the first separator; a bare name has an empty group.
func SplitQualifiedName(ref string) (group, name string) {
	group, name, found := strings.Cut(ref, QualifiedNameSeparator)
	if !found {
		return "", ref
	}
	return group, name
}

// GroupSummary is one item of listGroups: no member identities.
type GroupSummary struct {
	ID          string  `json:"id"`
	Name        string  `json:"name"`
	Description *string `json:"description"`
	MemberCount int     `json:"memberCount"`
	// Deleting is true for a group that is being deleted; only admins see such groups.
	Deleting  bool `json:"deleting"`
	CreatedAt Time `json:"createdAt"`
}

// GroupMember is a member of a group; Email is set for admins only.
type GroupMember struct {
	ID    string `json:"id"`
	Name  string `json:"name"`
	Email string `json:"email,omitempty"`
}

// GroupUsage counts the documents of a group space (admins only).
type GroupUsage struct {
	Tasks       int `json:"tasks"`
	Scripts     int `json:"scripts"`
	Scans       int `json:"scans"`
	Uploads     int `json:"uploads"`
	Credentials int `json:"credentials"`
}

// Total is the number of documents the group space holds.
func (u GroupUsage) Total() int { return u.Tasks + u.Scripts + u.Scans + u.Uploads + u.Credentials }

// Group is the response of getGroup, createGroup, updateGroup and addGroupMember: the summary with the
// members and the space's policy. MaxWorkers 0 means unlimited; Usage is set for admins only.
type Group struct {
	GroupSummary
	Members          []GroupMember `json:"members"`
	CanRunPrivileged bool          `json:"canRunPrivileged"`
	MaxWorkers       int           `json:"maxWorkers"`
	Usage            *GroupUsage   `json:"usage,omitempty"`
}

// CreateGroup is the body of createGroup. MaxWorkers nil keeps the deployment default.
type CreateGroup struct {
	Name             string   `json:"name"`
	Description      string   `json:"description,omitempty"`
	MemberIDs        []string `json:"memberIds,omitempty"`
	CanRunPrivileged bool     `json:"canRunPrivileged,omitempty"`
	MaxWorkers       *int     `json:"maxWorkers,omitempty"`
}

// UpdateGroup is the body of updateGroup; nil fields are left out. ClearDescription sends
// `"description": null` and wins over Description. The name of a group never changes.
type UpdateGroup struct {
	Description      *string
	ClearDescription bool
	CanRunPrivileged *bool
	MaxWorkers       *int
}

// Empty reports whether the update changes nothing (updateGroup needs at least one field).
func (u UpdateGroup) Empty() bool {
	return u.Description == nil && !u.ClearDescription && u.CanRunPrivileged == nil && u.MaxWorkers == nil
}

// MarshalJSON writes only the given fields; ClearDescription becomes `"description": null`.
func (u UpdateGroup) MarshalJSON() ([]byte, error) {
	out := map[string]any{}
	switch {
	case u.ClearDescription:
		out["description"] = nullValue{}
	case u.Description != nil:
		out["description"] = *u.Description
	}
	if u.CanRunPrivileged != nil {
		out["canRunPrivileged"] = *u.CanRunPrivileged
	}
	if u.MaxWorkers != nil {
		out["maxWorkers"] = *u.MaxWorkers
	}
	return marshalNoEscape(out)
}

// ListGroupsQuery holds the parameters of listGroups. UserID (admins) keeps the groups that have this
// member; Q is a group name prefix.
type ListGroupsQuery struct {
	PageQuery
	UserID string
	Q      string
}

// GroupInUseDetails is the details shape of groupInUse: what the group space still holds.
type GroupInUseDetails = GroupUsage

// SpaceSelector is the space filter of the list routes of spaced resources (listTasks, listScripts,
// listScans, listJobs, …); at most one field may be set. Group keeps one group space (id or name),
// UserID that user's personal space (non-admins: only their own id) and Mine the caller's personal
// space and groups (meaningful for admins, who otherwise see every space).
type SpaceSelector struct {
	Group  string
	UserID string
	Mine   bool
}

func (s SpaceSelector) set(q url.Values) {
	setIf(q, "group", s.Group)
	setIf(q, "userId", s.UserID)
	if s.Mine {
		q.Set("mine", "true")
	}
}

// MoveTarget is the body of the move routes (moveTask, moveScript, moveScan, moveUpload,
// moveCredential): the target group (id or name), or the caller's personal space when Group is empty.
type MoveTarget struct {
	Group string
}

// MarshalJSON writes `{"group": "<group>"}`, or `{"group": null}` for the personal space.
func (m MoveTarget) MarshalJSON() ([]byte, error) {
	var group any = nullValue{}
	if m.Group != "" {
		group = m.Group
	}
	return marshalNoEscape(map[string]any{"group": group})
}

// Compile-time checks that the custom encoders stay json.Marshalers.
var (
	_ json.Marshaler = UpdateGroup{}
	_ json.Marshaler = MoveTarget{}
)
