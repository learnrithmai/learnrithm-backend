import { Router } from "express";
import validate from "express-zod-safe";
import {
  getUser,
  getUserPlanCountry,
  updateUserInfo,
  UpdateUserPassword,
  DeleteUserInfo,
  UpdateUserLanguage,
} from "@controllers/user-controller";
import {
  getMe,
  updateImage,
  getQuizDashboard,
} from "@/controllers/user-data-controller";
import { asyncWrapper } from "@/middleware/asyncWrapper";
import frontendSessionAuth from "@/middleware/auth/frontendSessionAuth";
// import auth from "@/middleware/auth/passportJWTAuth";
import {
  getUserSchema,
  updateInfoSchema,
  updateLanguageSchema,
  updatePasswordSchema,
} from "@/validations/userSchema";

const router = Router({ mergeParams: true });

// Get single user
router.get("/:email", validate(getUserSchema), getUser);

// Get user country and plan for real time processing
router.get("/get-country-plan/:email", validate(getUserSchema), getUserPlanCountry);

// Update user password
router.post(
  "/update-password",
  validate(updatePasswordSchema),
  UpdateUserPassword,
);

// Update user infos UpdateUserLanguage
router.post("/update-info", validate(updateInfoSchema), updateUserInfo);

// Update user language 
router.post("/update-language", validate(updateLanguageSchema), UpdateUserLanguage);

// Update user password
router.post("/update-password", validate(updatePasswordSchema), UpdateUserPassword); 

// Delete date user infos
router.post("/delete-user/:email", validate(getUserSchema), DeleteUserInfo);

// â”€â”€â”€ Frontend-session-auth protected routes â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
router.get("/me", frontendSessionAuth, asyncWrapper(getMe));
router.post("/image", frontendSessionAuth, asyncWrapper(updateImage));