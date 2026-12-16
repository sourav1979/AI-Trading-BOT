import { DurableObject } from 'cloudflare:workers';
import type { Env } from '../env';
import { validSession } from '../lib/session';

export class CollaborationEvents extends DurableObject<Env> {
  async fetch(request: Request): Promise<Response> {
    if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') return new Response('WebSocket required',{status:426});
    if (this.ctx.getWebSockets().length >= 20) return new Response('Connection limit',{status:429});
    const pair = new WebSocketPair();
    const session = request.headers.get('X-Hub-Session');
    if (!session) return new Response('Unauthorized',{status:401});
    this.ctx.acceptWebSocket(pair[1]);
    pair[1].serializeAttachment({session,connected:Date.now()});
    return new Response(null,{status:101,webSocket:pair[0]});
  }
  async publish(conversationId: string): Promise<void> {
    for (const socket of this.ctx.getWebSockets()) {
      if(socket.readyState!==1)continue;
      const attachment = socket.deserializeAttachment() as {session:string;connected:number};
      if(!attachment?.session){socket.close(1008,'Session refresh required');continue;}
      if (!(await validSession(this.env, attachment.session)) || Date.now()-attachment.connected>3600000) { socket.close(1008,'Session refresh required'); continue; }
      try { socket.send(JSON.stringify({type:'changed',conversationId})); } catch { socket.close(1011,'Reconnect'); }
    }
  }
  webSocketMessage(socket: WebSocket): void { socket.close(1008,'Read-only events; use authenticated HTTP for messages'); }
  webSocketClose(socket: WebSocket, code: number): void { socket.close(code); }
}
