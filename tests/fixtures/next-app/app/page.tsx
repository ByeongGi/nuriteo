import Counter from "./counter";
import { Greeter } from "./greeter";

export default function Home() {
  return (
    <main>
      <h1 id="title">hello from next</h1>
      <Counter />
      <Greeter />
    </main>
  );
}
