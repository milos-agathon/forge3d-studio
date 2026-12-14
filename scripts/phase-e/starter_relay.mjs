import { createServer, connect } from "node:net";

export async function throttledGitHubProxy() {
  const host = "media.githubusercontent.com";
  const pauseAfterBytes = 1024 * 1024;
  const peers = new Set();
  const traffic = { tunneledBytes: 0, paused: false, released: false, connectRequests: 0 };
  const streams = new Set();
  let closed;
  const server = createServer(client => {
    // Each retry must transfer its own first MiB. A cancelled connection
    // cannot pause or close a subsequent curl process's TLS stream.
    let upstream, paused = false, received = 0;
    peers.add(client);
    client.on("error", () => {});
    client.once("close", () => { peers.delete(client); upstream?.destroy(); });
    let header = "";
    function handshake(chunk) {
      header += chunk.toString("ascii");
      if (header.length > 4096) { client.destroy(); return; }
      if (!header.endsWith("\r\n\r\n")) return;
      client.off("data", handshake);
      if (!header.startsWith(`CONNECT ${host}:443 HTTP/1.`) || /(?:^|\r\n)(?:Proxy-)?Authorization:/i.test(header)) {
        client.end("HTTP/1.1 403 Forbidden\r\n\r\n");
        return;
      }
      traffic.connectRequests++;
      traffic.paused = false;
      upstream = connect(443, host, () => {
        client.write("HTTP/1.1 200 Connection established\r\n\r\n");
        client.pipe(upstream);
      });
      peers.add(upstream);
      streams.add(upstream);
      upstream.on("error", error => { traffic.upstreamError = error.code; client.destroy(); });
      upstream.once("end", () => client.end());
      upstream.once("close", () => { peers.delete(upstream); streams.delete(upstream); });
      upstream.on("data", bytes => {
        traffic.tunneledBytes += bytes.length;
        received += bytes.length;
        if (!client.write(bytes)) {
          upstream.pause();
          client.once("drain", () => { if (!paused || traffic.released) upstream.resume(); });
        }
        if (!traffic.released && received >= pauseAfterBytes) {
          paused = true;
          traffic.paused = true;
          upstream.pause();
        }
      });
    }
    client.on("data", handshake);
  });
  await new Promise((ok, fail) => { server.once("error", fail); server.listen(0, "127.0.0.1", ok); });
  return {
    address: `http://127.0.0.1:${server.address().port}`, traffic,
    release() { traffic.released = true; for (const stream of streams) stream.resume(); },
    async close() {
      closed ??= new Promise(ok => {
        for (const socket of peers) socket.destroy();
        server.close(ok);
      });
      await closed;
    },
  };
}

