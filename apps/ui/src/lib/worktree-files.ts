export interface RecordedFileRoot { root: string; prefix: string; recordedRoot?:string;branch?:string;fileCount?:number;lastFileSequence?:number;agents?:{id:string;label:string}[];onDisk?:'present'|'removed'|'unavailable';checkout?:boolean }
const normalize = (value: string) => {
  const path = value.replace(/\\/g, '/').replace(/\/+$/, '');
  return /^[a-z]:\//i.test(path) ? path.toLowerCase() : path;
};

/** Only an exact recorded root match may enter the existing approved workspace reader. */
export function currentWorkspacePath(path:string, roots:RecordedFileRoot[], workspaceRoot:string|undefined):string|undefined {
  const root=roots.find(root=>path.startsWith(root.prefix+'/'));
  if(!root)return path;
  return workspaceRoot && normalize(root.root)===normalize(workspaceRoot) ? path.slice(root.prefix.length+1) : undefined;
}
