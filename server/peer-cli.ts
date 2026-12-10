import { fetchPeerFile, inspectPeer, listPeerTrash, restorePeerPath, sendPeerFile, sendPeerText, trashPeerPath } from './peer-client.ts'
import { connectPeerTasks } from './peer-task-client.ts'

const help = `npm run peer -- inspect <node-url> [expected-node-id]
npm run peer -- send-text <node-url> <expected-node-id> <message-id>
npm run peer -- send-file <node-url> <expected-node-id> <transfer-id> <local-path> [text]
npm run peer -- fetch-file <node-url> <expected-node-id> <remote-path> <local-path>
npm run peer -- trash-file <node-url> <expected-node-id> <remote-path>
npm run peer -- list-trash <node-url> <expected-node-id>
npm run peer -- restore-file <node-url> <expected-node-id> <record-id>
npm run peer -- submit-task <node-url> <expected-node-id> <request-id> [session-id]
npm run peer -- task-list <node-url> <expected-node-id> [limit]
npm run peer -- task-session <node-url> <expected-node-id> <session-id>
npm run peer -- task-status <node-url> <expected-node-id> <turn-id> [wait-seconds]
npm run peer -- task-cancel <node-url> <expected-node-id> <turn-id>
Use LINGNET_PEER_TOKEN and set LINGNET_NODE_ID for sending.
send-text reads plain text from stdin. submit-task reads a JSON object with instruction and optional
request_type, title, runtime, model, local_session, context, or steer.`
const args = process.argv.slice(2)
const token = process.env.LINGNET_PEER_TOKEN ?? ''

async function readText(limit = 80_000) {
  const chunks: Buffer[] = []
  let size = 0
  for await (const value of process.stdin) {
    const chunk = Buffer.from(value)
    size += chunk.length
    if (size > limit) throw new Error('节点消息超出长度上限')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks, size).toString('utf8')
}

try {
  if (!args.length || args[0] === '--help') console.log(help)
  else if (args[0] === 'inspect' && args.length >= 2 && args.length <= 3) {
    console.log(JSON.stringify(await inspectPeer(args[1]!, token, args[2])))
  } else if (args[0] === 'send-text' && args.length === 4) {
    console.log(JSON.stringify(await sendPeerText(args[1]!, token, args[2]!, args[3]!,
      process.env.LINGNET_NODE_ID ?? '', process.env.LINGNET_NODE_NAME ?? '', await readText())))
  } else if (args[0] === 'send-file' && (args.length === 5 || args.length === 6)) {
    console.log(JSON.stringify(await sendPeerFile(args[1]!, token, args[2]!, args[3]!,
      process.env.LINGNET_NODE_ID ?? '', process.env.LINGNET_NODE_NAME ?? '', args[4]!, args[5])))
  } else if (args[0] === 'fetch-file' && args.length === 5) {
    console.log(JSON.stringify(await fetchPeerFile(args[1]!, token, args[2]!, args[3]!, args[4]!)))
  } else if (args[0] === 'trash-file' && args.length === 4) {
    console.log(JSON.stringify(await trashPeerPath(args[1]!, token, args[2]!, args[3]!)))
  } else if (args[0] === 'list-trash' && args.length === 3) {
    console.log(JSON.stringify(await listPeerTrash(args[1]!, token, args[2]!)))
  } else if (args[0] === 'restore-file' && args.length === 4) {
    console.log(JSON.stringify(await restorePeerPath(args[1]!, token, args[2]!, args[3]!)))
  } else if (args[0] === 'submit-task' && (args.length === 4 || args.length === 5)) {
    let payload: unknown
    try { payload = JSON.parse(await readText(100_000)) } catch (error) {
      if (!(error instanceof SyntaxError)) throw error
      throw new Error('任务输入需要 JSON 对象')
    }
    const client = await connectPeerTasks(args[1]!, token, args[2]!)
    console.log(JSON.stringify(await client.submit(args[3]!, payload, {
      id: process.env.LINGNET_NODE_ID ?? '', name: process.env.LINGNET_NODE_NAME,
    }, args[4])))
  } else if (args[0] === 'task-list' && (args.length === 3 || args.length === 4)) {
    const client = await connectPeerTasks(args[1]!, token, args[2]!)
    console.log(JSON.stringify(await client.list(args[3] === undefined ? undefined : Number(args[3]))))
  } else if (args[0] === 'task-session' && args.length === 4) {
    const client = await connectPeerTasks(args[1]!, token, args[2]!)
    console.log(JSON.stringify(await client.session(args[3]!)))
  } else if (args[0] === 'task-status' && (args.length === 4 || args.length === 5)) {
    const client = await connectPeerTasks(args[1]!, token, args[2]!)
    console.log(JSON.stringify(await client.status(args[3]!, args[4] === undefined ? undefined : Number(args[4]))))
  } else if (args[0] === 'task-cancel' && args.length === 4) {
    const client = await connectPeerTasks(args[1]!, token, args[2]!)
    console.log(JSON.stringify(await client.cancel(args[3]!)))
  } else throw new Error(help)
} catch (error) {
  console.error(error instanceof Error ? error.message : '节点校验失败')
  process.exitCode = 1
}
