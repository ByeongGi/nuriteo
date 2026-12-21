import { ApiError, events, get, post } from "./api.js";
import { session } from "./session.js";

const $ = (id) => document.getElementById(id);
const time = new Intl.DateTimeFormat("ko", { hour: "2-digit", minute: "2-digit" });

let rooms = [];
let roomId;
/** 지금 방의 스트림을 끊는 데 씁니다. */
let connection = new AbortController();

function show() {
  const entered = session.current !== undefined;
  $("enter").hidden = entered;
  $("chat").hidden = !entered;
  if (entered) $("me").textContent = session.current.user.name;
  else $("name").focus();
}

function leave() {
  connection.abort();
  roomId = undefined;
  session.set(undefined);
  show();
}

/** 오류를 `target`에 보여 줍니다. 토큰이 만료됐으면 첫 화면으로 갑니다. */
async function attempt(target, work) {
  $(target).textContent = "";
  try {
    await work();
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) leave();
    $(target).textContent = error instanceof ApiError ? error.message : "서버에 연결하지 못했습니다.";
  }
}

async function loadRooms() {
  ({ rooms } = await get("/api/rooms"));
  drawRooms();
}

function drawRooms() {
  $("rooms").replaceChildren(...rooms.map((room) => {
    const button = document.createElement("button");
    button.type = "button";
    // 사용자가 쓴 글은 언제나 textContent로 넣습니다. innerHTML에 넣으면 스크립트가 실행될 수 있습니다.
    button.textContent = room.name;
    if (room.id === roomId) button.setAttribute("aria-current", "true");
    button.addEventListener("click", () => openRoom(room.id));
    const item = document.createElement("li");
    item.append(button);
    return item;
  }));
}

function drawMessage(message) {
  const item = document.createElement("li");
  if (message.user.id === session.current.user.id) item.className = "mine";
  const name = document.createElement("strong");
  name.textContent = message.user.name;
  const at = document.createElement("time");
  at.dateTime = message.at;
  at.textContent = time.format(new Date(message.at));
  const text = document.createElement("p");
  text.textContent = message.text;
  item.append(name, at, text);

  const list = $("messages");
  // 지난 대화를 읽는 중이면 화면을 끌어내리지 않습니다.
  const isAtEnd = list.scrollHeight - list.scrollTop - list.clientHeight < 60;
  list.append(item);
  if (isAtEnd) list.scrollTop = list.scrollHeight;
}

async function openRoom(id) {
  if (id === roomId) return;
  connection.abort();
  connection = new AbortController();
  const { signal } = connection;
  roomId = id;
  $("room-name").textContent = rooms.find((room) => room.id === id).name;
  $("messages").replaceChildren();
  $("members").textContent = "";
  $("chat-error").textContent = "";
  drawRooms();

  let lastId = 0;
  let wait = 500;
  while (!signal.aborted) {
    try {
      for await (const { type, data } of events(`/api/rooms/${id}/events?after=${lastId}`, signal)) {
        if (signal.aborted) return;
        $("status").textContent = "";
        wait = 500;
        if (type === "members") $("members").textContent = `${data.length}명: ${data.map((user) => user.name).join(", ")}`;
        if (type === "message" && data.id > lastId) {
          lastId = data.id;
          drawMessage(data);
        }
      }
    } catch (error) {
      if (signal.aborted) return;
      if (error instanceof ApiError && error.status < 500) {
        if (error.status === 401) leave();
        else $("chat-error").textContent = error.message;
        return;
      }
    }
    // 서버가 다시 켜지는 동안입니다. 점점 길게 기다렸다가 놓친 메시지부터 받습니다.
    $("status").textContent = "다시 연결하는 중";
    await new Promise((resolve) => setTimeout(resolve, wait));
    wait = Math.min(wait * 2, 8000);
  }
}

async function start() {
  show();
  await loadRooms();
  // openRoom은 방을 나갈 때까지 끝나지 않으므로 기다리지 않습니다.
  void openRoom(rooms[0].id);
}

$("enter").addEventListener("submit", (event) => {
  event.preventDefault();
  void attempt("enter-error", async () => {
    session.set(await post("/api/session", { name: $("name").value }));
    await start();
  });
});

$("new-room").addEventListener("submit", (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  void attempt("chat-error", async () => {
    const { room } = await post("/api/rooms", { name: form.elements.name.value });
    form.reset();
    await loadRooms();
    void openRoom(room.id);
  });
});

$("send").addEventListener("submit", (event) => {
  event.preventDefault();
  const field = event.currentTarget.elements.text;
  if (field.value.trim() === "") return;
  void attempt("chat-error", async () => {
    // 보낸 메시지도 스트림으로 돌아오므로 여기서 그리지 않습니다.
    await post(`/api/rooms/${roomId}/messages`, { text: field.value });
    field.value = "";
  });
});

$("send").elements.text.addEventListener("keydown", (event) => {
  // 한글을 조합하는 중의 Enter는 글자를 확정할 뿐이므로 보내지 않습니다.
  if (event.key !== "Enter" || event.shiftKey || event.isComposing) return;
  event.preventDefault();
  $("send").requestSubmit();
});

$("leave").addEventListener("click", leave);

if (session.current === undefined) show();
else void attempt("chat-error", start);
