const notFound = (req, res) =>
  res.status(404).json({ success: false, message: `Route not found: ${req.method} ${req.path}` });

// eslint-disable-next-line no-unused-vars
const errorHandler = (err, req, res, next) => {
  // Malformed ids and invalid input are the client's fault, not a server crash.
  let status = err.status || err.statusCode || 500;
  if (err.name === "CastError") status = 400;
  if (err.name === "ValidationError") status = 400;
  if (err.type === "entity.too.large") status = 413;
  if (err.type === "entity.parse.failed") status = 400;

  if (status >= 500) console.error(err);
  // Internal details are only shown when NODE_ENV is explicitly "development" (an unset value hides them).
  const expose = status < 500 || process.env.NODE_ENV === "development";
  res.status(status).json({
    success: false,
    message: expose ? (status === 400 && err.name === "CastError" ? "Invalid id" : err.message) : "Server error",
  });
};

module.exports = { notFound, errorHandler };
