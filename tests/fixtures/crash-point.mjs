const point = process.argv[2]
if (point === 'owner-follower') {
  console.log(`CRASH_POINT:${point}`)
  process.exit(23)
}
console.log('unexpected point')
