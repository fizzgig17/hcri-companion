jest.mock('../src/hcri/apiConfig', () => ({ HCRI_API_BASE: 'https://example.test' }));
const mockFetch = jest.fn();
jest.mock('../src/hcri/fetchWithTimeout', () => ({ __esModule: true, default: (...a: any[]) => mockFetch(...a), UPLOAD_TIMEOUT_MS: 1000 }));

import { uploadRuntimeToHcri } from '../src/hcri/uploadRuntimeToHcri';
import { setLiveDetailsNow, getLiveDetailsNow } from '../src/hcri/liveStation';

describe('run notes', () => {
  beforeEach(() => mockFetch.mockReset().mockResolvedValue({ ok: true }));

  it('sends the note with the run when there is one', async () => {
    const err = await uploadRuntimeToHcri({ label: 'Warrior', intervalSeconds: 1, values: [3, 2, 1], notes: 'Samsung 50S, turbo' }, 'tok');
    expect(err).toBeNull();
    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(body.items[0].notes).toBe('Samsung 50S, turbo');
  });

  it('omits notes when the run has none', async () => {
    await uploadRuntimeToHcri({ label: 'Warrior', intervalSeconds: 1, values: [3, 2, 1] }, 'tok');
    expect('notes' in JSON.parse(mockFetch.mock.calls[0][1].body).items[0]).toBe(false);
  });

  it('keeps the live note details trimmed for the run to pick up', () => {
    setLiveDetailsNow('  18650 cell, mode 2  ');
    expect(getLiveDetailsNow()).toBe('18650 cell, mode 2');
    setLiveDetailsNow('');
    expect(getLiveDetailsNow()).toBe('');
  });
});
