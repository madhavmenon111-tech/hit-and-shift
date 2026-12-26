// Set this to your wss:// URL when the static files are hosted apart from the server.
export const SERVER_URL = '';

export function createNet({ onMessage, onDrop }) {
  let ws = null;
  const url = SERVER_URL || `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}`;
  const detach = () => { if (ws) { ws.onopen = ws.onmessage = ws.onclose = null; ws.close(); ws = null; } };
  return {
    send(m) { if (ws?.readyState === 1) ws.send(JSON.stringify(m)); },
    open(first) { // fresh socket, then send `first`
      detach();
      ws = new WebSocket(url);
      ws.onopen = () => ws.send(JSON.stringify(first));
      ws.onmessage = e => { try { onMessage(JSON.parse(e.data)); } catch (err) { console.error(err); } };
      ws.onclose = () => { ws = null; onDrop(); };
    },
    close: detach
  };
}
