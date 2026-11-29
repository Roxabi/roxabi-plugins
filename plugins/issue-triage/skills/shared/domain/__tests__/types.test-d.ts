/**
 * Type test, checked by `bun run typecheck`: the shared domain types module
 * exposes only the issue reference its callers import. The Dev Core dashboard
 * and workspace models had no consumer; a feature that needs one of those
 * shapes defines it at its own boundary.
 */
import type * as DomainTypes from '../types'

export type IssueReference = DomainTypes.ParsedIssueRef

// @ts-expect-error retired Dev Core model
export type SubIssue = DomainTypes.SubIssue
// @ts-expect-error retired Dev Core model
export type BlockRef = DomainTypes.BlockRef
// @ts-expect-error retired Dev Core model
export type Issue = DomainTypes.Issue
// @ts-expect-error retired Dev Core model
export type CICheck = DomainTypes.CICheck
// @ts-expect-error retired Dev Core model
export type PR = DomainTypes.PR
// @ts-expect-error retired Dev Core model
export type Project = DomainTypes.Project
// @ts-expect-error retired Dev Core model
export type Branch = DomainTypes.Branch
// @ts-expect-error retired Dev Core model
export type Worktree = DomainTypes.Worktree
// @ts-expect-error retired Dev Core model
export type BuildStep = DomainTypes.BuildStep
// @ts-expect-error retired Dev Core model
export type VercelDeployment = DomainTypes.VercelDeployment
// @ts-expect-error retired Dev Core model
export type BranchCI = DomainTypes.BranchCI
// @ts-expect-error retired Dev Core model
export type WorkflowRun = DomainTypes.WorkflowRun
// @ts-expect-error retired Dev Core model
export type ProjectFieldIds = DomainTypes.ProjectFieldIds
