import * as z from 'zod/v4/mini'

export const taskStatus = z.enum([
  'draft',
  'planning',
  'blocked',
  'awaiting_approval',
  'queued',
  'running',
  'paused',
  'reconnecting',
  'awaiting_test',
  'testing',
  'awaiting_selection',
  'verifying',
  'awaiting_merge_approval',
  'cancelling',
  'completed',
  'cancelled',
  'rejected',
  'failed',
  'needs_revision',
])
export type TaskStatus = z.infer<typeof taskStatus>
export const nodeStatus = z.enum([
  'pending',
  'running',
  'succeeded',
  'failed',
  'skipped',
  'blocked',
  'cancelled',
  'reconnecting',
])
export const invocationStatus = z.enum([
  'pending',
  'running',
  'succeeded',
  'failed',
  'cancelled',
  'unknown',
  'blocked',
  'reconnecting',
])
export const taskMode = z.enum(['single', 'smart', 'custom'])
export const decisionTier = z.enum(['L0', 'L1', 'L2'])
export type NodeStatus = z.infer<typeof nodeStatus>
export type InvocationStatus = z.infer<typeof invocationStatus>
export type TaskMode = z.infer<typeof taskMode>
export type DecisionTier = z.infer<typeof decisionTier>
