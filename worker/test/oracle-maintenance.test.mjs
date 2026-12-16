import { describe, expect, it, vi } from 'vitest';
import { scheduleOracleReboot } from '../../vps/agents/maintenance.mjs';

describe('Oracle-only reboot execution', () => {
  it('rejects other hosts without running any command', async () => {
    const run = vi.fn();
    await expect(scheduleOracleReboot(run, 'other-server')).rejects.toThrow('allowlisted');
    expect(run).not.toHaveBeenCalled();
  });
  it('rejects invalid instance metadata before scheduling reboot', async () => {
    const run = vi.fn().mockResolvedValue({ stdout: JSON.stringify({ shape: 'wrong-shape' }) });
    await expect(scheduleOracleReboot(run, 'oracle-mumbai')).rejects.toThrow('identity');
    expect(run).toHaveBeenCalledTimes(1);
  });
  it('verifies the Oracle instance and schedules a delayed reboot', async () => {
    const run = vi.fn().mockResolvedValueOnce({ stdout: JSON.stringify({ shape: 'VM.Standard.A1.Flex' }) }).mockResolvedValueOnce({ stdout: '' });
    await expect(scheduleOracleReboot(run, 'oracle-mumbai')).resolves.toContain('one minute');
    expect(run.mock.calls[1]).toEqual(['sudo', ['-n', 'shutdown', '-r', '+1', 'ai-trading-bot Coordinator maintenance']]);
  });
});
