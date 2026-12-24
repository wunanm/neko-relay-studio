/** Read the actual port after a TCP listener reports that it is ready.
 * @param {Pick<import('node:net').Server, 'address'>} server
 */
export function tcpPort(server) {
  const address = server.address();
  if (!address || typeof address === 'string') throw Error('尚未监听 TCP 端口。');
  return address.port;
}
