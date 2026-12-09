import type { DisclaimerFormat } from '../utils/enums'
import type { IsoDate } from './common'

// Disclaimer page representations (docs/api.md, tag disclaimer).

export interface Disclaimer {
  /** SCANTOR_DISCLAIMER_URL; null without one */
  url: string | null
  enabled: boolean
  format: DisclaimerFormat
  title: string
  content: string
  /** 0 before the first save; +1 per save */
  revision: number
  /** url set && enabled && content non-empty (after trim) */
  published: boolean
  /** published && content contains {{optOutForm}} */
  formActive: boolean
  updatedAt: IsoDate | null
  updatedBy: string | null
}

export interface DisclaimerPreview {
  html: string
}

/** `InstanceInfo.disclaimer`: the published page only. */
export interface PublishedDisclaimer {
  url: string
  formActive: boolean
}
