import app from "../Backend/Nodejs/src/server.js";

export default function handleApiRequest(req, res) {
  const requestUrl = new URL(req.url || "/", "http://localhost");
  const apiPath = requestUrl.searchParams.get("__path");

  if (apiPath !== null) {
    const pathSegments = apiPath.split("/").filter(Boolean);
    requestUrl.pathname = `/api/${pathSegments.map(encodeURIComponent).join("/")}`;
    requestUrl.searchParams.delete("__path");
    req.url = `${requestUrl.pathname}${requestUrl.search}`;
  }

  return app(req, res);
}
