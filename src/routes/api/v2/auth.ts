import { Router } from "express";
import validate from "express-zod-safe";

import {
  registerUser,
  login,
  logout,
  refreshTokens,
  forgotPassword,
  resetPassword,
  sendVerificationEmail,
  verifyEmail,
} from "@controllers/auth-controller";
import {
  validateSignupEmail,
  validateReferralGet,
  validateReferralPost,
  checkAuthMethod,
} from "@/controllers/auth-support-controller";
import { asyncWrapper } from "@/middleware/asyncWrapper";
import {
  registerUserSchema,
  loginSchema,
  forgotPasswordSchema,
  resetPasswordSchema,
  verifyEmailSchema,
} from "@/validations/authSchema";

const router = Router({ mergeParams: true });


// Apply validation with the custom error handler
router.post("/register", validate(registerUserSchema), registerUser);

//test
router.get("/test", async (req, res) => {
  const ip =
    req.headers["x-forwarded-for"]?.toString().split(",")[0] ||
    req.socket.remoteAddress;

  // Optional: Use fetch to call a GeoIP API
  const geoRes = await fetch(`https://ipapi.co/${ip}/json/`);
  const geoData = await geoRes.json();

  console.log("User country:", geoData.country_name);
  res.send("test");
});

// User login
router.post("/login", validate(loginSchema), login);