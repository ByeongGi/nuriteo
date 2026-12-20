/**
 * The Studio tour shown the first time a user opens the Studio. Whether it was finished or
 * dismissed is kept per user in this browser's localStorage; the help page can clear it so the
 * tour shows again.
 */

export type StudioTourTarget = "files" | "editor" | "terminal" | "preview" | "save";

export interface StudioTourStep {
  readonly description: string;
  readonly target: StudioTourTarget;
  readonly title: string;
}

export const STUDIO_TOUR_STEPS: readonly StudioTourStep[] = [
  {
    target: "files",
    title: "파일 트리",
    description: "프로젝트 파일과 폴더가 여기에 있습니다. 파일을 누르면 편집기에서 열리고, 오른쪽 클릭으로 새 파일·이름 바꾸기·삭제를 할 수 있습니다."
  },
  {
    target: "editor",
    title: "편집기",
    description: "코드를 고치면 로컬 초안에 자동으로 적용되어 미리보기에 바로 보입니다. 여러 파일을 탭으로 열고 나란히 볼 수 있습니다."
  },
  {
    target: "terminal",
    title: "터미널",
    description: "하단 패널에서 npm install, npm run dev 같은 명령을 실행합니다. 상단의 ‘하단 패널’ 버튼이나 Ctrl+`로 열고 닫습니다."
  },
  {
    target: "preview",
    title: "미리보기",
    description: "실행 중인 앱이 오른쪽 미리보기에 보입니다. 새 창으로 열거나 주소를 바꿔 다른 화면을 볼 수 있습니다."
  },
  {
    target: "save",
    title: "서버에 저장",
    description: "로컬 초안은 이 탭에만 있습니다. ‘서버에 저장’을 누르면 새 버전으로 남고, 다음에 열 때 그대로 이어집니다."
  }
];

export const STUDIO_TOUR_STORAGE_PREFIX = "nuriteo:studio-tour:v1:";

/** The storage key for one user. Users sharing a browser each see the tour once. */
export function studioTourStorageKey(userId: string): string {
  return `${STUDIO_TOUR_STORAGE_PREFIX}${userId}`;
}

type TourStorage = Pick<Storage, "getItem" | "removeItem" | "setItem">;

function browserStorage(): TourStorage | undefined {
  try {
    return globalThis.localStorage;
  } catch {
    // Storage can be blocked (for example by site settings); the tour then never shows.
    return undefined;
  }
}

/** True when this user has not finished or dismissed the tour in this browser. */
export function shouldShowStudioTour(userId: string, storage: TourStorage | undefined = browserStorage()): boolean {
  if (storage === undefined) return false;
  try {
    return storage.getItem(studioTourStorageKey(userId)) === null;
  } catch {
    return false;
  }
}

export function markStudioTourSeen(userId: string, storage: TourStorage | undefined = browserStorage()): void {
  try {
    storage?.setItem(studioTourStorageKey(userId), "seen");
  } catch {
    // Without storage the tour may show again next time, which is harmless.
  }
}

export function resetStudioTour(userId: string, storage: TourStorage | undefined = browserStorage()): void {
  try {
    storage?.removeItem(studioTourStorageKey(userId));
  } catch {
    // Nothing to reset when storage is unavailable.
  }
}

export interface StudioTourState {
  readonly open: boolean;
  readonly step: number;
}

export type StudioTourAction = "back" | "close" | "next" | "start";

export const CLOSED_STUDIO_TOUR: StudioTourState = { open: false, step: 0 };

/** Moves through the steps; going past the last one closes the tour. */
export function studioTourReducer(state: StudioTourState, action: StudioTourAction): StudioTourState {
  switch (action) {
    case "start":
      return { open: true, step: 0 };
    case "close":
      return CLOSED_STUDIO_TOUR;
    case "back":
      return state.open ? { open: true, step: Math.max(0, state.step - 1) } : state;
    case "next":
      if (!state.open) return state;
      return state.step + 1 >= STUDIO_TOUR_STEPS.length ? CLOSED_STUDIO_TOUR : { open: true, step: state.step + 1 };
  }
}
