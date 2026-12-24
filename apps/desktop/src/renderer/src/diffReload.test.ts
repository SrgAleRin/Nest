import { describe, expect, it } from 'vitest';
import { planDiffReload } from './diffReload';
import { diffRequestKey, type DiffRequest } from './diffTarget';

function diffRequest(patch: Partial<DiffRequest> = {}): DiffRequest {
  return { taskId: 'task-a', mode: 'both', path: 'src/app.ts', ...patch };
}

describe('planDiffReload', () => {
  it('is loaded when the same request object was read at this version', () => {
    const request = diffRequest();
    expect(
      planDiffReload({
        request,
        version: 4,
        loaded: { request, version: 4 },
        inFlightKey: null,
      }),
    ).toBe('loaded');
  });

  it('loads the same request when it is loaded at another version and nothing is in flight', () => {
    const request = diffRequest();
    expect(
      planDiffReload({
        request,
        version: 5,
        loaded: { request, version: 4 },
        inFlightKey: null,
      }),
    ).toBe('load');
  });

  it('follows up when nothing is loaded and the same view is in flight', () => {
    const request = diffRequest();
    expect(
      planDiffReload({
        request,
        version: 2,
        loaded: null,
        inFlightKey: diffRequestKey(request),
      }),
    ).toBe('follow-up');
  });

  it('follows up when the same request is loaded at an older version and is in flight', () => {
    const request = diffRequest();
    expect(
      planDiffReload({
        request,
        version: 3,
        loaded: { request, version: 2 },
        inFlightKey: diffRequestKey(request),
      }),
    ).toBe('follow-up');
  });

  it('loads when the in-flight read belongs to another file, mode or task', () => {
    const request = diffRequest();
    expect(
      planDiffReload({
        request,
        version: 3,
        loaded: null,
        inFlightKey: diffRequestKey(diffRequest({ path: 'src/other.ts' })),
      }),
    ).toBe('load');
    expect(
      planDiffReload({
        request,
        version: 3,
        loaded: null,
        inFlightKey: diffRequestKey(diffRequest({ mode: 'unstaged' })),
      }),
    ).toBe('load');
    expect(
      planDiffReload({
        request,
        version: 3,
        loaded: null,
        inFlightKey: diffRequestKey(diffRequest({ taskId: 'task-b' })),
      }),
    ).toBe('load');
  });

  it('prefers loaded over an in-flight read of the same key', () => {
    const request = diffRequest();
    expect(
      planDiffReload({
        request,
        version: 7,
        loaded: { request, version: 7 },
        inFlightKey: diffRequestKey(request),
      }),
    ).toBe('loaded');
  });
});
