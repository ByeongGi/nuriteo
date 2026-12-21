// 세션은 탭마다 따로 둡니다. 그래서 탭 두 개로 두 사람이 될 수 있습니다.
const KEY = "express-chat";
let current;

try {
  current = JSON.parse(sessionStorage.getItem(KEY)) ?? undefined;
} catch {
  // 저장소가 막혀 있으면 새로고침할 때마다 다시 들어옵니다.
}

export const session = {
  get current() {
    return current;
  },
  set(value) {
    current = value;
    try {
      if (value === undefined) sessionStorage.removeItem(KEY);
      else sessionStorage.setItem(KEY, JSON.stringify(value));
    } catch {
      // 이 탭이 열려 있는 동안은 메모리의 값으로 충분합니다.
    }
  }
};
