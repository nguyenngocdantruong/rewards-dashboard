"use strict";

// null means there was no usable session. A successful scan can return [].
function exitNodesFromStatus(status) {
  if (status?.BackendState !== "Running") return null;
  const nodes = [];
  for (const peer of [status.Self, ...Object.values(status.Peer || {})]) {
    if (!peer?.ExitNodeOption && !peer?.ExitNode) continue;
    const ips = peer.TailscaleIPs || [];
    const ip = ips.find((addr) => /^\d+\./.test(addr)) || ips[0];
    if (ip) nodes.push({
      ip,
      hostName: peer.HostName || "",
      dnsName: String(peer.DNSName || "").replace(/\.$/, ""),
      os: peer.OS || "",
      online: Boolean(peer.Online),
      tags: Array.isArray(peer.Tags) ? peer.Tags : [],
    });
  }
  return nodes;
}

module.exports = { exitNodesFromStatus };
