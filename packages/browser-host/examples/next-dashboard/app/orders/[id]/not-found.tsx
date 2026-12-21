import Link from "next/link";

export default function OrderNotFound() {
  return (
    <section className="panel">
      <h1>주문을 찾을 수 없습니다</h1>
      <p>지워졌거나 주문 번호가 잘못됐습니다.</p>
      <Link href="/orders">주문 목록으로</Link>
    </section>
  );
}
