const probe = process.argv[2]
if (probe === 'scope-mismatch') {
  console.log(`REFUSED:${probe}`)
  process.exit(17)
}
console.log('unexpected probe')
