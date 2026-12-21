"use client";

export default function ErrorPage({ error, reset }: Readonly<{ error: Error & { digest?: string }; reset: () => void }>) {
  return (
    <section className="panel" role="alert">
      <h1>화면을 불러오지 못했습니다</h1>
      <p>잠시 뒤 다시 시도하세요. 계속되면 아래 번호로 서버 로그를 찾아보세요.</p>
      <p className="muted">{error.digest ?? error.message}</p>
      <button type="button" onClick={reset}>다시 시도</button>
    </section>
  );
}
