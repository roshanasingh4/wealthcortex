import { afterEach, describe, expect, it, vi } from 'vitest';
import { api } from '../../lib/api.js';
import { mockFetch } from '../../test/helpers.jsx';

afterEach(() => vi.unstubAllGlobals());

describe('api.upload', () => {
  it('posts the FormData as it is and lets the browser set the multipart content type', async () => {
    const fetchMock = mockFetch({ 'POST /api/accounts/5/documents': [201, { id: 1, file_name: 'sample-agreement.txt' }] });
    const form = new FormData();
    form.append('kind', 'agreement');
    form.append('file', new Blob(['sample']), 'sample-agreement.txt');

    const saved = await api.upload('/accounts/5/documents', form);

    expect(saved).toEqual({ id: 1, file_name: 'sample-agreement.txt' });
    const [, init] = fetchMock.mock.calls[0];
    expect(init.method).toBe('POST');
    expect(init.body).toBe(form);
    expect(init.headers['Content-Type']).toBeUndefined();
  });
});
