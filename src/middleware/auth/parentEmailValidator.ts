import { Request, Response, NextFunction } from 'express';

/**
 * Middleware to validate parent email requirement for users under 19 years old
 * @param req Request object
 * @param res Response object
 * @param next NextFunction to call the next middleware
 */
export const validateParentEmail = (req: Request, res: Response, next: NextFunction) => {
  // Skip validation for non-registration routes
  if (!req.path.includes('/register')) {
    return next();
  }

  const { age, parentsEmail } = req.body;
  
  // If age is provided and user is under 19, parent's email is required
  if (age && age < 19) {
    if (!parentsEmail) {
      return res.status(400).json({
        errorMsg: "Parent's email is required for users under 19 years of age",
        field: "parentsEmail"
      });
    }
    
    // Basic email format validation
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailRegex.test(parentsEmail)) {
      return res.status(400).json({
        errorMsg: "Please provide a valid parent's email address",
        field: "parentsEmail"
      });
    }
  }
  
  next();
};
