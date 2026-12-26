/** Read the actual port after a TCP listener reports that it is ready. */

export function tcpPort(server: Pick<import('node:net').Server, 'address'>) {
  const address = server.address()
  if (!address || typeof address === 'string') throw Error('尚未监听 TCP 端口。')
  return address.port
}
