import { beforeEach, describe, expect, it, vi } from 'vitest'
import { getNodeId } from '../adapters/github-adapter'

function reply(data: unknown): Response {
  return new Response(JSON.stringify(data), { status: 200 })
}

describe('getNodeId', () => {
  beforeEach(() => {
    vi.stubEnv('GITHUB_TOKEN', 'fixture')
    vi.stubGlobal('fetch', vi.fn())
  })

  it("returns an issue's node id from the issues endpoint", async () => {
    vi.mocked(fetch).mockResolvedValue(reply({ number: 42, node_id: 'I_42' }))
    await expect(getNodeId(42, 'Acme/app')).resolves.toBe('I_42')
    expect(String(vi.mocked(fetch).mock.calls[0][0])).toBe('https://api.github.com/repos/Acme/app/issues/42')
  })

  it('refuses a pull request, naming it, instead of returning its node id', async () => {
    vi.mocked(fetch).mockResolvedValue(
      reply({ number: 7, node_id: 'PR_7', pull_request: { url: 'https://api.github.com/repos/Acme/app/pulls/7' } }),
    )
    await expect(getNodeId(7, 'Acme/app')).rejects.toThrow('Acme/app#7 is a pull request, not an issue')
  })
})
