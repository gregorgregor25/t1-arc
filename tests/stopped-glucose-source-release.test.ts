import { beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import type { GlucoseSource } from '@/data/contracts';
import { releaseStoppedGlucoseSourceSelection } from '@/data/aaps/localAapsSource';
import { CompositeGlucoseSource } from '@/data/live/CompositeGlucoseSource';
import { MemoryGlucoseHistoryStore } from '@/data/persistence/GlucoseHistoryStore';
import type { DataSourceStatus, GlucoseReading } from '@/domain/models';

const mocks = vi.hoisted(() => ({
  status: vi.fn(),
  clear: vi.fn(),
  transaction: vi.fn(),
  acquire: vi.fn(),
  cancelAlerts: vi.fn(),
  run: vi.fn(),
}));

vi.mock('../modules/t1arc-glucose-display', () => ({
  default: {
    getAapsLocalStatusAsync: mocks.status,
    clearStoppedGlucoseSourceAsync: mocks.clear,
  },
}));
vi.mock('@/data/privacy/localDataWriteEpoch', () => ({
  acquireLocalDataWriteLease: mocks.acquire,
  withLocalDataWriteLeaseTransaction: mocks.transaction,
}));
vi.mock('@/data/persistence/t1arcDatabase', () => ({
  openT1ArcDatabase: vi.fn(),
}));
vi.mock('@/data/persistence/SqliteGlucoseHistoryStore', () => ({
  upsertGlucoseReadingsInTransaction: vi.fn(),
}));
vi.mock('@/data/glucoseAlerts/glucoseAlertPreferences', () => ({
  invalidateGlucoseAlertsForSourceReplacement: mocks.cancelAlerts,
}));

const NOW = Date.UTC(2026, 10, 28, 17);

function status(selectedSourceId: string | undefined, supported = true) {
  return {
    supported,
    ...(selectedSourceId === undefined ? {} : { selectedSourceId }),
    selectionGeneration: 4,
    writeEpoch: 7,
    bufferedCount: 0,
  };
}

function reading(sourceId: string, mmolL: number, timestamp = NOW): GlucoseReading {
  return {
    id: `${sourceId}:${timestamp}`,
    sourceId,
    timestamp,
    receivedAt: timestamp + 1_000,
    mmolL,
    trend: 'flat',
    quality: 'measured',
  };
}

class FakeCloudSource implements GlucoseSource {
  refreshCalls = 0;
  constructor(readonly sourceId: string, private readonly store: MemoryGlucoseHistoryStore) {}
  async refresh() {
    this.refreshCalls += 1;
  }
  async getReadings(range: { start: number; end: number }) {
    return this.store.getReadings(range, this.sourceId);
  }
  async getLatestReading() {
    return this.store.getLatestReading(this.sourceId);
  }
  async getStatus(): Promise<DataSourceStatus> {
    const latest = await this.getLatestReading();
    return {
      id: this.sourceId,
      label: this.sourceId,
      detail: this.sourceId,
      freshness: latest ? 'current' : 'missing',
      origin: 'live',
      dataThrough: latest?.timestamp,
      isLive: true,
    };
  }
}

describe('connecting a source after AAPS was turned off', () => {
  beforeEach(() => {
    mocks.status.mockReset();
    mocks.clear.mockReset().mockImplementation(async () => status(undefined));
    mocks.acquire.mockReset().mockResolvedValue({ epoch: 7 });
    mocks.cancelAlerts.mockReset().mockResolvedValue(undefined);
    mocks.run.mockReset().mockResolvedValue(undefined);
    mocks.transaction.mockReset().mockImplementation(
      async (_lease, work) => work({ runAsync: mocks.run }),
    );
  });

  it('returns the stopped selection to unset', async () => {
    mocks.status.mockResolvedValue(status('none'));
    await expect(releaseStoppedGlucoseSourceSelection()).resolves.toBe(true);
    expect(mocks.cancelAlerts).toHaveBeenCalledTimes(1);
    expect(mocks.clear).toHaveBeenCalledWith(7);
    expect(mocks.cancelAlerts.mock.invocationCallOrder[0])
      .toBeLessThan(mocks.clear.mock.invocationCallOrder[0]!);
  });

  it('archives the stopped AAPS session in a committed transaction before clearing', async () => {
    mocks.status.mockResolvedValue(status('none'));
    await releaseStoppedGlucoseSourceSelection();
    expect(mocks.transaction).toHaveBeenCalledTimes(2);
    expect(mocks.run).toHaveBeenCalledWith(
      expect.stringContaining('UPDATE glucose_readings'),
      'aaps-history:7:4:', 'aaps-history', 'aaps-history:7:4:', 'aaps-local',
    );
    expect(mocks.run).toHaveBeenCalledWith(
      'DELETE FROM source_sync_state WHERE source_id = ?', 'aaps-local',
    );
    // The archive transaction has finished before the native selection changes.
    const archiveTransactionEnd = mocks.transaction.mock.results[0]!.value;
    await archiveTransactionEnd;
    expect(mocks.run.mock.invocationCallOrder.at(-1))
      .toBeLessThan(mocks.clear.mock.invocationCallOrder[0]!);
  });

  it('stops if the source changed between archiving and clearing', async () => {
    mocks.status
      .mockResolvedValueOnce(status('none'))
      .mockResolvedValueOnce({ ...status('none'), selectionGeneration: 5 });
    await expect(releaseStoppedGlucoseSourceSelection()).rejects.toThrow('changed');
    expect(mocks.clear).not.toHaveBeenCalled();
    mocks.status
      .mockResolvedValueOnce(status('none'))
      .mockResolvedValueOnce(status('aaps-local'));
    await expect(releaseStoppedGlucoseSourceSelection()).resolves.toBe(false);
    expect(mocks.clear).not.toHaveBeenCalled();
  });

  it('uses the caller lease so an erase in between rejects the change', async () => {
    mocks.status.mockResolvedValue(status('none'));
    const lease = { epoch: 9 };
    await releaseStoppedGlucoseSourceSelection(lease as never);
    expect(mocks.acquire).not.toHaveBeenCalled();
    expect(mocks.transaction).toHaveBeenCalledWith(lease, expect.any(Function));
    expect(mocks.clear).toHaveBeenCalledWith(9);
  });

  it('lets a superseded lease or native epoch rejection fail the change', async () => {
    mocks.status.mockResolvedValue(status('none'));
    mocks.clear.mockRejectedValueOnce(new Error('superseded by a privacy erase'));
    await expect(releaseStoppedGlucoseSourceSelection()).rejects.toThrow('privacy erase');
    mocks.transaction.mockRejectedValueOnce(new Error('superseded'));
    await expect(releaseStoppedGlucoseSourceSelection()).rejects.toThrow('superseded');
  });

  it.each([
    ['AAPS in use', status('aaps-local')],
    ['a source already saved', status('dexcom-share')],
    ['no saved choice', status(undefined)],
    ['a phone without the native selector', status('none', false)],
  ])('changes nothing with %s', async (_label, current) => {
    mocks.status.mockResolvedValue(current);
    await expect(releaseStoppedGlucoseSourceSelection()).resolves.toBe(false);
    expect(mocks.clear).not.toHaveBeenCalled();
    expect(mocks.cancelAlerts).not.toHaveBeenCalled();
    expect(mocks.run).not.toHaveBeenCalled();
  });

  it('reports a selection the phone did not clear', async () => {
    mocks.status.mockResolvedValue(status('none'));
    mocks.clear.mockResolvedValue(status('none'));
    await expect(releaseStoppedGlucoseSourceSelection())
      .rejects.toThrow('could not be switched back on');
  });

  it('shows and syncs every connected source and imported history again', async () => {
    const store = new MemoryGlucoseHistoryStore();
    await store.upsertReadings([
      reading('t1arc-librelinkup', 6.2),
      reading('dexcom-share', 6.4, NOW - 60_000),
      reading('glooko-cgm', 7.0, NOW - 86_400_000),
    ]);
    const libre = new FakeCloudSource('t1arc-librelinkup', store);
    const dexcom = new FakeCloudSource('dexcom-share', store);
    let selected: string | undefined = 'none';
    const composite = new CompositeGlucoseSource(
      [libre, dexcom], store, async () => selected,
    );

    // The reported state: signed in, readings saved, nothing shown or synced.
    await composite.refresh();
    expect(libre.refreshCalls + dexcom.refreshCalls).toBe(0);
    await expect(composite.getLatestReading()).resolves.toBeUndefined();

    mocks.status.mockImplementation(async () => status(selected));
    mocks.clear.mockImplementation(async () => {
      selected = undefined;
      return status(undefined);
    });
    await releaseStoppedGlucoseSourceSelection();

    await composite.refresh();
    expect(libre.refreshCalls).toBe(1);
    expect(dexcom.refreshCalls).toBe(1);
    await expect(composite.getLatestReading()).resolves.toMatchObject({
      sourceId: 't1arc-librelinkup',
      mmolL: 6.2,
    });
    const day = await composite.getReadings({ start: NOW - 2 * 86_400_000, end: NOW + 1 });
    expect(day.map((value) => value.sourceId).sort())
      .toEqual(['dexcom-share', 'glooko-cgm', 't1arc-librelinkup']);
    await expect(composite.getStatus(NOW)).resolves.toMatchObject({
      freshness: 'current',
      isLive: true,
    });
  });
});

describe('opening the app while glucose sources are stopped', () => {
  // DataProvider needs a device runtime to render, so pin the startup contract
  // in its source: live configuration ends the stopped state before sources
  // are built, demo configuration keeps it, and only an erase stops startup.
  const provider = readFileSync(
    resolve(__dirname, '../src/providers/DataProvider.tsx'),
    'utf8',
  );
  const configure = provider.slice(
    provider.indexOf('const configure = useCallback('),
    provider.indexOf('loadOwnedLibreLinkUpConnection(writeLease),'),
  );

  it('ends the stopped state on every live launch before loading sources', () => {
    expect(configure).toMatch(
      /if \(requestedMode === ["']demo["']\) \{[\s\S]*stopAapsLocalSourceForDemoInTransaction[\s\S]*\} else \{[\s\S]*releaseStoppedGlucoseSourceSelection\(writeLease\)/,
    );
  });

  it('opens the app even if the release fails, unless an erase superseded it', () => {
    expect(configure).toMatch(
      /await releaseStoppedGlucoseSourceSelection\(writeLease\)\.catch\(\s*\(error\) => \{\s*if \(isLocalDataWriteSupersededError\(error\)\) throw error;\s*\},?\s*\)/,
    );
  });
});
