export interface Pairing { controlOrigin:string; macId:string; deviceCode:string; secret:string; pairedAt:number; }
export interface SnapshotRef { id:string; alias:string; entryId:string; versionId:string; surface?:string; available?:boolean; }
export interface Room { id:string; name:string; prefix:string; nextNumber:number; demos:SnapshotRef[]; }
export interface Bootstrap {
  roomId:string|null; room:Room|null; demos:SnapshotRef[]; suggestedTitle:string; activeSession:string|null;
  allowSampleInputs:boolean; eventsKey:string;
}
export interface LiveMeta {
  sessionId:string; title:string; startedAt:number; roomId:string|null; room:Room|null; device:Object;
  demoId:string; demos:SnapshotRef[]; catalog:SnapshotRef[]; allowSampleInputs:boolean;
}
export interface RawRef { id:string; originalFileName:string; rawFileSha256:string; selectedEntryId:string; entryPath:string; size:number; }
export interface Receipt { committed:boolean; id:string; title:string; count:number; digest:string; traceDigest:string; }
export interface Command { commandId:string; type:string; sessionId?:string; demoId?:string; }
export interface WireRow { seq:number; event:Object; step:Object|null; }
export interface LiveReply { meta:LiveMeta; rows?:WireRow[]; interruptions?:number[][]; boundary?:WireRow; }
