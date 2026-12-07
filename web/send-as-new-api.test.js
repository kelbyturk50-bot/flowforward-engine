import { afterEach, describe, expect, it, vi } from 'vitest';
import { api } from './src/api.js';

afterEach(() => {
  vi.unstubAllGlobals();
});

function stubFetch(status, body) {
  const fetchMock = vi.fn(async () => ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  }));
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

describe('send as new email client', () => {
  it('posts one empty object to /api/proposals/:id/send-as-new', async () => {
    const fetchMock = stubFetch(200, { id: 9, status: 'sent' });
    await api.sendAsNewProposal(9);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(
      'http://localhost:3000/api/proposals/9/send-as-new',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({}),
      }),
    );

    const refused = vi.fn(async () => ({
      ok: false,
      status: 409,
      json: async () => ({ error: 'Already sending.' }),
    }));
    vi.stubGlobal('fetch', refused);
    await expect(api.sendAsNewProposal(9)).rejects.toMatchObject({
      message: 'Already sending.',
      status: 409,
    });
    expect(refused).toHaveBeenCalledTimes(1);
  });
});
