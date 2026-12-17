import { defineEventHandler } from 'h3'
import { handleExportLinkRequest } from '../../services/exports/link-route'

// `/dl/**`, export links (docs/api.md §9): method-less, so HEAD and POST reach the handler (405 there) instead of
// falling through to the page renderer; no defineRouteMeta, so it stays outside OpenAPI, the operation registry, MCP and
// the authorization matrix, like `/mcp`. The logic lives in services/exports/link-route.ts.

export default defineEventHandler(handleExportLinkRequest)
