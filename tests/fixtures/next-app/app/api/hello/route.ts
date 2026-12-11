export async function GET(request: Request) {
  return Response.json({ hello: "route", method: request.method, path: new URL(request.url).pathname });
}
