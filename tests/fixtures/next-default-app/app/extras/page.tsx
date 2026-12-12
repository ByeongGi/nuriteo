import Image from "next/image";
import photo from "@/public/photo.png";
import { Counter } from "./counter";

export default function Extras() {
  return (
    <main className="flex flex-col gap-4 p-8">
      <h1 id="extras-title" className="text-2xl font-semibold">
        Extras
      </h1>
      <Counter />
      <Image id="photo-static" src={photo} alt="A gradient, imported" placeholder="blur" />
      <Image id="photo-public" src="/photo.png" alt="A gradient, from public" width={96} height={64} />
    </main>
  );
}
