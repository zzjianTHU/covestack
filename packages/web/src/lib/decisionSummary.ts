interface MergeRequest {
  kind: 'merge_request';
  sessionId: string;
  initiator: string;
  branch: string;
  baseCommitSha: string;
  headCommitSha: string;
  filesChanged: string[];
  lineage: {id:string;parentRunId?:string|null}[];
}

export function mergeRequest(summary:string): MergeRequest | null {
  try {
    const value=JSON.parse(summary);
    if(value?.kind!=='merge_request' || typeof value.sessionId!=='string' ||
      typeof value.initiator!=='string' || typeof value.branch!=='string' ||
      !Array.isArray(value.filesChanged) || !value.filesChanged.every((p:unknown)=>typeof p==='string') ||
      !Array.isArray(value.lineage) || !value.lineage.every((r:MergeRequest['lineage'][number])=>typeof r?.id==='string'))
      return null;
    return value;
  } catch { return null; }
}

export function decisionSummary(summary:string) {
  const request=mergeRequest(summary);
  if(!request) return summary;
  const lineage=request.lineage.map(run=>run.parentRunId ? run.parentRunId+' → '+run.id : run.id);
  return [
    '发起成员　'+request.initiator,
    '分支　'+request.branch,
    '基线 Commit　'+(request.baseCommitSha || '未知'),
    '最新 Commit　'+(request.headCommitSha || '未知'),
    '变更文件（'+request.filesChanged.length+'）',
    ...request.filesChanged,
    '运行接力链',
    ...(lineage.length ? lineage : ['暂无运行记录']),
  ].join('\n');
}
