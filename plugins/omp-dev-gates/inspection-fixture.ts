// Fictional GitHub GraphQL data for inspection tests and local operator exercises.
export function connection<T>(nodes: T[]) {
  return { nodes, totalCount: nodes.length, pageInfo: { hasNextPage: false } }
}

export function inspectionFixture() {
  return {
    data: {
      repository: {
        nameWithOwner: 'Acme/Books',
        issue: {
          number: 42,
          url: 'https://github.com/Acme/Books/issues/42',
          title: 'Improve the catalog',
          body: 'Keep existing books searchable.',
          updatedAt: '2026-01-02T03:04:05Z',
          state: 'OPEN',
          labels: connection([{ name: 'size:M' }, { name: 'enhancement' }]),
          parent: null,
          subIssuesSummary: { total: 0 },
          subIssues: connection([]),
          issueDependenciesSummary: { blockedBy: 0, totalBlockedBy: 0, blocking: 0, totalBlocking: 0 },
          blockedBy: connection([]),
          blocking: connection([]),
          closedByPullRequestsReferences: connection([]),
          timelineItems: connection([]),
          linkedBranches: connection([]),
          comments: connection([]),
        },
      },
    },
  }
}
