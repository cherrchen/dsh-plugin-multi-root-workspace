// These launch paths start the ordinary Host. Neither the desired setting
// nor a subsequent renderer reload supplies a supervised successor.
export function ordinaryLaunchChecks(host, mode) {
  if (mode !== 'enhanced') return []
  return [{
    id: host + '-enhanced-effective',
    kind: 'sequence',
    assertion: 'Enhanced runs in the claimed successor after verified clean exit, paired provider checks and registration',
    expected: 'supervised Enhanced cold start with a new generation',
    actual: 'ordinary Host launch without a supervised Enhanced successor',
    result: 'not-run',
  }]
}
