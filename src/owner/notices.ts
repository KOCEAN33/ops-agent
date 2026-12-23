import type { StopTarget, TurnCut, Write } from "../store";

const KIND = { deployments: "Deployment", statefulsets: "StatefulSet", cronjobs: "CronJob", pods: "Pod" };

// Names pass the API server's own pattern, so they hold no markdown.
export const actionOf = (t: StopTarget) => {
  const object = `${KIND[t.kind]} \`${t.namespace}/${t.name}\``;
  if (t.kind === "cronjobs") return `${object} 일시 중지`;
  return t.kind === "pods" ? `${object} 삭제 후 재시작` : `${object} 0으로 축소`;
};

const undoOf = (undo: string | null) => (undo === null ? "필요 없음, 컨트롤러가 새 Pod를 띄웁니다" : `\`${undo}\``);

// What code, not the model, writes to the owner in Discord and issues, in the
// owner's language. Text the model reads stays in English beside the code that
// sends it.
export const notices = {
  sessionClosed: "이슈가 닫혀 이 세션을 종료합니다. 같은 알림 그룹의 다음 알림은 새 스레드와 새 이슈로 시작합니다.",
  replyToClosed: "이슈가 닫혀 종료된 세션이라 이 답글에는 응답하지 않습니다. 같은 알림 그룹의 다음 알림은 새 스레드로 시작합니다.",
  turnDropped: (attempts: number) => `이 알림의 조사가 ${attempts}번 실패해 중단했습니다. 오류는 agent 로그에 있습니다.`,
  // Also the issue's cause when the turn recorded none.
  turnStopped: "답을 내기 전에 중단했습니다. 이번 조사가 비용 또는 단계 한도에 닿았습니다.",
  // Follows the answer of a turn a limit cut.
  turnCut: (cut: TurnCut, steps: number, usd: number) => {
    const why = {
      steps: "단계 한도에 닿아",
      budget: "비용 한도에 닿아",
      "repeated-calls": "같은 조회를 반복해",
      "failed-calls": "조회가 연달아 실패해",
    }[cut];
    return `이번 조사는 ${why} 도중에 멈췄습니다. (${steps}단계, ${usd.toFixed(2)} USD)`;
  },
  noAnswer: "답 없이 끝났습니다. 다시 한 번 요청했지만 model이 텍스트를 내지 않았습니다.",
  refused: "model의 안전 분류기가 요청을 거부해 답 없이 끝났습니다.",
  approvalRequest: (t: StopTarget, undo: string | null, minutes: number) =>
    `임시 조치 승인 요청: ${actionOf(t)}\nPVC는 그대로 둡니다.\n되돌리기: ${undoOf(undo)}\n${minutes}분 안에 버튼을 누르지 않으면 요청은 무효가 됩니다.`,
  approve: "승인",
  deny: "거부",
  approved: "승인했습니다.",
  denied: "거부했습니다.",
  approvalVoid: "이미 끝났거나 무효가 된 요청이라 아무것도 하지 않습니다.",
  autonomousStop: (threat: string, what: string, t: StopTarget, undo: string | null, unlabeled: string[]) =>
    [
      `클러스터 위협으로 승인 없이 임시 조치를 실행합니다: ${actionOf(t)}`,
      `위협: ${threat}, ${what}`,
      `되돌리기: ${undoOf(undo)}`,
      "이 스레드에 답글을 달기 전에는 같은 위협으로 다른 workload를 멈추지 않습니다.",
      ...(unlabeled.length > 0 ? [`stoppable label이 없어 후보에서 빠진 workload: ${unlabeled.join(", ")}`] : []),
    ].join("\n"),
  monthlyCap: "이번 달 model 비용 한도에 닿았습니다. 알림은 다음 달(UTC)까지 조사하지 않고, Alertmanager를 통해 Discord에는 그대로 옵니다.",
  instructionsMissing: "운영 지침 clone이 없어 기본 지침만으로 조사합니다. 지침 git-sync sidecar의 로그를 확인하세요.",
  seedFailed: "SQLite 파일이 새로 만들어졌는데 metrics store에서 이번 달 model 비용을 읽지 못했습니다. 이번 달 한도는 0부터 셉니다.",
};

export const issueText = {
  symptom: "증상",
  cause: "원인",
  fix: "해결 방안",
  recommended: "권장",
  alternatives: "대안",
  confirm: "확인 방법",
  noFix: "기록된 해결 방안 없음.",
  actions: "조치",
  noActions: "임시 조치 없음.",
  action: (w: Write) =>
    [
      `- ${new Date(w.at).toISOString().slice(0, 16).replace("T", " ")} UTC, ${actionOf(w)}, ${w.threat === null ? "소유자 승인" : `자율 정지(${w.threat})`}`,
      ...(w.state === null ? ["  - API 응답을 받지 못해 실행됐는지 알 수 없습니다. 현재 상태를 확인하세요."] : []),
      `  - 되돌리기: ${undoOf(w.undo)}`,
    ].join("\n"),
  earlier: (ref: string) => `이 알림 그룹의 이전 이슈: ${ref}`,
  fallbackSymptom: (alertname: string, namespace: string | null, firing: number) =>
    `${alertname}, ${namespace === null ? "클러스터 전체" : `${namespace} 네임스페이스`}, 알림 ${firing}개 발생 중.`,
};
