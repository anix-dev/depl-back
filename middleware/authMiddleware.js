import jwt from "jsonwebtoken";
export const authMiddleware = (req, res, next) => {
  try {
    const token = req.headers["authorization"]?.split(" ")[1];
    if (!token) {
      return res.status(401).json({
        success: false,
        message: "No token provided. Authorization denied.",
      });
    }
    jwt.verify(token, process.env.JWT_SECRET, (err, decoded) => {
      if (err) {
        return res.status(401).json({
          success: false,
          message: "Invalid or expired token.",
        });
      }
      if (decoded.typ === "refresh") {
        return res.status(401).json({
          success: false,
          message: "Invalid or expired token.",
        });
      }
      const userId = decoded.userId ?? decoded.id ?? null;
      req.user = { ...decoded, userId, id: userId };
      next();
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: "Internal server error",
    });
  }
};
