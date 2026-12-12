export function GET(): Response {
  return Response.json({ secret: process.env.SERVER_SECRET ?? null });
}
