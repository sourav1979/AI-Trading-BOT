// Scheduling gives the probe time to acknowledge the command before the host restarts.
export async function scheduleOracleReboot(run, host) {
  if (host !== 'oracle-mumbai') throw Error('Reboot target is not the allowlisted Oracle host');
  const { stdout } = await run('curl', ['-fsS', '--max-time', '5', '-H', 'Authorization: Bearer Oracle', 'http://169.254.169.254/opc/v2/instance/']);
  const instance = JSON.parse(stdout);
  if (instance.shape !== 'VM.Standard.A1.Flex') throw Error('Oracle instance identity check failed');
  await run('sudo', ['-n', 'shutdown', '-r', '+1', 'ai-trading-bot Coordinator maintenance']);
  return 'Oracle VPS reboot scheduled in one minute';
}
