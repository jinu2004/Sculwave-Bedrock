/**
 * Direct transport (Bedrock Dedicated Server): HTTP + WebSocket through @minecraft/server-net.
 * This is the original behaviour. It must NOT be imported by the Realm build.
 */
import { HttpHeader, HttpRequest, HttpRequestMethod, http } from '@minecraft/server-net';
import { SocketIOClient } from '../backend/SocketIOClient';
export const TRANSPORT_KIND = "direct";
class DirectHttp {
    async postJson(serverUrl, path, body) {
        const request = new HttpRequest(`${serverUrl}${path}`);
        request.setMethod(HttpRequestMethod.Post);
        request.setHeaders([new HttpHeader("Content-Type", "application/json")]);
        request.setBody(JSON.stringify(body));
        const response = await http.request(request);
        return { status: response.status, body: response.body };
    }
}
export function createHttp() {
    return new DirectHttp();
}
export function createSocket(serverUrl, namespace) {
    return new SocketIOClient(serverUrl, namespace);
}
export function isTransportPlayer(_name) {
    return false;
}
export function handleTransportScriptEvent(_event) {
    return false;
}
export function transportAdminCommand(_id, _message, _sender) {
    return false;
}
export function onTransportPlayerSpawn(_player) { }
export function onTransportPlayerLeave(_name) { }
export function describeTransport() {
    return "direct (server-net)";
}
//# sourceMappingURL=direct.js.map