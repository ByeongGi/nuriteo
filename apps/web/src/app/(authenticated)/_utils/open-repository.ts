import { PROJECT_PATH_LIMITS_TEXT, PROJECT_SIZE_LIMITS_TEXT } from "@/projects/_utils/project-limits.ts";
import { ApiError } from "@/services/http/api.ts";

import type { Workspace } from "@nuriteo/api-client";

/** The field violation the server answers with for a path the Studio cannot open. */
const UNSUPPORTED_PATH = "UNSUPPORTED_PATH";

export const OPEN_INPUT_ERROR = "프로젝트 이름과 주소를 확인하고 다시 시도하세요.";

/** The personal workspace is the default destination; otherwise the first one. */
export function defaultWorkspace(workspaces: readonly Workspace[]): Workspace | undefined {
  return workspaces.find((workspace) => workspace.ownerType === "user") ?? workspaces[0];
}

/** Korean copy for every failure the repository import can report. */
export function openRepositoryError(error: unknown): string {
  if (!(error instanceof ApiError)) return "저장소를 가져오지 못했습니다. 잠시 후 다시 시도하세요.";
  if (error.code === "COMMIT_OUTCOME_UNKNOWN") {
    return "프로젝트가 만들어졌을 수 있습니다. 워크스페이스에서 먼저 확인한 뒤 다시 시도하세요.";
  }
  if (error.fieldErrors.some((violation) => violation.code === UNSUPPORTED_PATH)) {
    return `저장소에 Studio가 열 수 없는 경로의 파일이 있습니다. 파일 경로는 ${PROJECT_PATH_LIMITS_TEXT}까지 열 수 있습니다. 주소 끝에 /tree/<브랜치>/<폴더>를 붙여 필요한 폴더만 열어 보세요.`;
  }
  switch (error.status) {
    case 401:
      return "세션이 종료되어 로그아웃되었습니다. 다시 로그인한 뒤 시도하세요.";
    case 403:
      return "이 워크스페이스에 프로젝트를 만들 권한이 없습니다. 다른 워크스페이스를 고르세요.";
    case 404:
      return "저장소나 브랜치·태그·폴더를 찾을 수 없습니다. 주소를 확인하세요. 비공개 저장소라면 프로젝트 설정의 Git 연동에서 계정을 먼저 연결하세요.";
    case 409:
      return "이미 있는 프로젝트 주소입니다. 주소를 바꾸거나 다른 워크스페이스를 고르세요.";
    case 413:
      return `저장소가 너무 커서 가져올 수 없습니다. Studio는 ${PROJECT_SIZE_LIMITS_TEXT}까지 엽니다. 주소 끝에 /tree/<브랜치>/<폴더>를 붙여 필요한 폴더만 열어 보세요.`;
    case 429:
      return "Git 호스트의 요청 한도에 도달했습니다. 잠시 후 다시 시도하세요.";
    case 400:
    case 422:
      return OPEN_INPUT_ERROR;
    case 504:
      return "저장소를 가져오는 데 시간이 너무 오래 걸렸습니다. 필요한 폴더만 열거나 잠시 후 다시 시도하세요.";
    default:
      return "저장소를 가져오지 못했습니다. 잠시 후 다시 시도하세요.";
  }
}
