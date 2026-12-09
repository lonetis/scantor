// Push notifications (docs/api.md §4.3, docs/data-model.md §4.17): the trigger catalog shared by the server, the UI and
// the tests. A trigger names a family of events (docs/data-model.md §4.11) a user can subscribe to; the server maps
// events onto triggers in server/services/notifications/triggers.ts. New triggers are appended here and there. Events
// of a user's personal space notify that user, events of a group space every current member (each by their own
// subscriptions), and events without a space (node events, opt-out requests) the subscribed admins.

export const NOTIFICATION_TRIGGERS = [
  'scanFinished',
  'scanPaused',
  'scanProblem',
  'revisionBuilt',
  'nodeAvailability',
  'scriptRunCompleted',
  'scriptRunFailed',
  'optOutRequested',
] as const
export type NotificationTrigger = (typeof NOTIFICATION_TRIGGERS)[number]

export interface NotificationTriggerInfo {
  title: string
  description: string
  /** only admins may subscribe (the events have no owner, docs/data-model.md §4.11) */
  adminOnly: boolean
}

export const NOTIFICATION_TRIGGER_INFO: Record<NotificationTrigger, NotificationTriggerInfo> = {
  scanFinished: {
    title: 'Scan finished',
    description: 'A scan of yours or of one of your groups completed, failed, or was cancelled by the platform.',
    adminOnly: false,
  },
  scanPaused: {
    title: 'Scan paused by the platform',
    description: 'The platform paused a running scan of yours or of one of your groups, for example because too many analyses failed.',
    adminOnly: false,
  },
  scanProblem: {
    title: 'Scan problem',
    description: 'An error condition was raised on a scan of yours or of one of your groups: a crash loop, a failed image pull, a broker alarm.',
    adminOnly: false,
  },
  revisionBuilt: {
    title: 'Revision built',
    description: 'A revision build of a task of yours or of one of your groups finished: the revision is ready or failed.',
    adminOnly: false,
  },
  nodeAvailability: {
    title: 'Node availability',
    description: 'A node went offline or came back online (admins only).',
    adminOnly: true,
  },
  scriptRunCompleted: {
    title: 'Script run completed',
    description: 'A script run of a script of yours or of one of your groups completed.',
    adminOnly: false,
  },
  scriptRunFailed: {
    title: 'Script run failed',
    description: 'A script run of a script of yours or of one of your groups failed: its build, its script or the platform.',
    adminOnly: false,
  },
  optOutRequested: {
    title: 'Opt-out request',
    description: 'Someone submitted an opt-out request through the disclaimer page (admins only).',
    adminOnly: true,
  },
}

/** Triggers of settings that were never saved. */
export const DEFAULT_NOTIFICATION_TRIGGERS: readonly NotificationTrigger[] = ['scanFinished', 'scanPaused', 'scanProblem']

/** ntfy topic names (the characters ntfy accepts). */
export const NTFY_TOPIC_PATTERN = /^[A-Za-z0-9_-]{1,64}$/
export const NTFY_TOKEN_MAX_LENGTH = 256
