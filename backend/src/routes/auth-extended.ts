import { Router } from 'express';
import { body } from 'express-validator';
import { prisma } from '../prisma';
import bcrypt from 'bcryptjs';
import speakeasy from 'speakeasy';
import QRCode from 'qrcode';
import { authMiddleware, adminMiddleware, AuthRequest, generateToken, verifyPassword } from '../utils/auth';
import { successResponse, errorResponse, validateUUID, handleValidationErrors } from '../utils/response';
import { authRateLimit } from '../utils/rate-limit';
import crypto from 'crypto';
import { logAudit } from '../utils/audit';
import logger from '../utils/logger';
import { asyncHandler } from '../utils/async-handler';

const router = Router();

// Backup codes are low-entropy (8 hex chars), so hash them before storage.
const BACKUP_CODE_SALT_ROUNDS = 10;

async function hashBackupCodes(codes: string[]): Promise<string> {
  const hashes = await Promise.all(
    codes.map((code) => bcrypt.hash(code.toUpperCase(), BACKUP_CODE_SALT_ROUNDS))
  );
  return hashes.join(',');
}

async function verifyBackupCode(
  input: string,
  storedHashes: string
): Promise<{ index: number; remaining: string[] } | null> {
  const codes = storedHashes.split(',').filter(Boolean);
  for (let i = 0; i < codes.length; i++) {
    if (await bcrypt.compare(input.toUpperCase(), codes[i])) {
      const remaining = [...codes];
      remaining.splice(i, 1);
      return { index: i, remaining };
    }
  }
  return null;
}

// ==================== MFA Routes ====================

// Generate MFA secret and QR code
router.post('/mfa/setup', authMiddleware, asyncHandler(async (req: AuthRequest, res) => {
  const userId = req.user!.id;
  const user = await prisma.user.findUnique({ where: { id: userId } });
    
  if (!user) {
    return errorResponse(res, 'User not found', 404);
  }

  // Generate new TOTP secret
  const secret = speakeasy.generateSecret({
    name: `OrdoVertex:${user.email}`,
    issuer: 'OrdoVertex'
  });

  // Generate QR code
  const qrCodeUrl = await QRCode.toDataURL(secret.otpauth_url!);

  // Temporarily store secret (not verified yet)
  await prisma.mFASettings.upsert({
    where: { userId },
    create: {
      userId,
      totpSecret: secret.base32,
      totpEnabled: false,
      totpVerified: false
    },
    update: {
      totpSecret: secret.base32,
      totpEnabled: false,
      totpVerified: false
    }
  });

  return successResponse(res, {
    secret: secret.base32,
    qrCode: qrCodeUrl,
    manualEntryKey: secret.base32
  });
}));

// Verify and enable MFA
router.post('/mfa/verify', authMiddleware, authRateLimit(), asyncHandler(async (req: AuthRequest, res) => {
  const { token } = req.body;
  const userId = req.user!.id;

  const mfaSettings = await prisma.mFASettings.findUnique({
    where: { userId }
  });

  if (!mfaSettings || !mfaSettings.totpSecret) {
    return errorResponse(res, 'MFA not set up', 400);
  }

  // Verify token
  const verified = speakeasy.totp.verify({
    secret: mfaSettings.totpSecret,
    encoding: 'base32',
    token,
    window: 2 // Allow 2 steps (60 seconds) time drift
  });

  if (!verified) {
    return errorResponse(res, 'Invalid verification code', 400);
  }

  // Generate backup codes
  const backupCodes = Array.from({ length: 10 }, () => 
    crypto.randomBytes(4).toString('hex').toUpperCase()
  );

  // Hash backup codes before storing
  const hashedBackupCodes = await hashBackupCodes(backupCodes);

  // Enable MFA
  await prisma.mFASettings.update({
    where: { userId },
    data: {
      totpEnabled: true,
      totpVerified: true,
      backupCodes: hashedBackupCodes,
      lastVerifiedAt: new Date()
    }
  });

  await prisma.user.update({
    where: { id: userId },
    data: { mfaEnabled: true }
  });

  return successResponse(res, {
    message: 'MFA enabled successfully',
    backupCodes
  });
}));

// Disable MFA
router.post('/mfa/disable', authMiddleware, asyncHandler(async (req: AuthRequest, res) => {
  const { token, password } = req.body;
  const userId = req.user!.id;

  const user = await prisma.user.findUnique({ where: { id: userId } });
  if (!user) {
    return errorResponse(res, 'User not found', 404);
  }

  // Verify password
  const validPassword = await bcrypt.compare(password, user.password!);
  if (!validPassword) {
    return errorResponse(res, 'Invalid password', 400);
  }

  const mfaSettings = await prisma.mFASettings.findUnique({
    where: { userId }
  });

  if (!mfaSettings || !mfaSettings.totpEnabled) {
    return errorResponse(res, 'MFA is not enabled', 400);
  }

  // Verify MFA token
  const verified = speakeasy.totp.verify({
    secret: mfaSettings.totpSecret!,
    encoding: 'base32',
    token,
    window: 2
  });

  if (!verified) {
    return errorResponse(res, 'Invalid verification code', 400);
  }

  // Disable MFA
  await prisma.mFASettings.update({
    where: { userId },
    data: {
      totpEnabled: false,
      totpVerified: false,
      totpSecret: null,
      backupCodes: null,
      backupCodesUsed: 0
    }
  });

  await prisma.user.update({
    where: { id: userId },
    data: { mfaEnabled: false }
  });

  return successResponse(res, { message: 'MFA disabled successfully' });
}));

// Get MFA status
router.get('/mfa/status', authMiddleware, asyncHandler(async (req: AuthRequest, res) => {
  const userId = req.user!.id;

  const mfaSettings = await prisma.mFASettings.findUnique({
    where: { userId }
  });

  return successResponse(res, {
    enabled: mfaSettings?.totpEnabled || false,
    verified: mfaSettings?.totpVerified || false,
    backupCodesAvailable: mfaSettings?.backupCodes ? 
      mfaSettings.backupCodes.split(',').length - mfaSettings.backupCodesUsed : 0,
    lastVerifiedAt: mfaSettings?.lastVerifiedAt
  });
}));

// Use backup code
// SECURITY: A backup code is a SECOND factor, not a replacement for the
// password. The previous implementation accepted {email, backupCode} with no
// auth and no password check, making a 32-bit backup code a single-factor
// full-session credential (claude audit A2). Now this route requires the
// password AND a backup code, so possession of one backup code alone cannot
// take over an account.
router.post('/mfa/backup', authRateLimit(), asyncHandler(async (req, res) => {
  const { email, password, backupCode } = req.body;

  if (!email || !password || !backupCode) {
    return errorResponse(res, 'Email, password, and backup code are required', 400);
  }

  const user = await prisma.user.findUnique({ where: { email } });
  if (!user || !user.mfaEnabled || !user.password) {
    return errorResponse(res, 'Invalid request', 400);
  }

  // Verify password first — backup code is the second factor, not the only one
  const passwordValid = await verifyPassword(password, user.password);
  if (!passwordValid) {
    return errorResponse(res, 'Invalid credentials', 401);
  }

  const mfaSettings = await prisma.mFASettings.findUnique({
    where: { userId: user.id }
  });

  if (!mfaSettings || !mfaSettings.backupCodes) {
    return errorResponse(res, 'No backup codes available', 400);
  }

  const match = await verifyBackupCode(backupCode, mfaSettings.backupCodes);

  if (!match) {
    return errorResponse(res, 'Invalid backup code', 400);
  }

  // Remove used code
  await prisma.mFASettings.update({
    where: { userId: user.id },
    data: {
      backupCodes: match.remaining.join(','),
      backupCodesUsed: { increment: 1 }
    }
  });

  // Generate auth token via the shared helper so JWT_EXPIRES_IN is respected
  const token = generateToken(user.id, user.email, user.role);

  await logAudit({
    actorId: user.id,
    action: 'auth.mfa_backup_login',
    targetType: 'user',
    targetId: user.id,
    req: req as any
  });

  return successResponse(res, {
    token,
    user: {
      id: user.id,
      email: user.email,
      name: user.name,
      role: user.role
    },
    backupCodesRemaining: match.remaining.length
  });
}));

// ==================== SAML SSO Routes ====================

// Get SAML configuration (admin only)
router.get('/saml/config', authMiddleware, adminMiddleware, asyncHandler(async (req: AuthRequest, res) => {
  const configs = await prisma.sAMLConfig.findMany({
    select: {
      id: true,
      provider: true,
      entityId: true,
      entryPoint: true,
      callbackUrl: true,
      logoutUrl: true,
      isActive: true,
      createdAt: true,
      updatedAt: true
    }
  });

  return successResponse(res, configs);
}));

const samlConfigValidation = [
  body('provider').trim().notEmpty().withMessage('provider is required'),
  body('entityId').trim().notEmpty().withMessage('entityId is required'),
  body('entryPoint').trim().notEmpty().withMessage('entryPoint is required').isURL().withMessage('entryPoint must be a valid URL'),
  body('cert').trim().notEmpty().withMessage('cert is required'),
  body('callbackUrl').trim().notEmpty().withMessage('callbackUrl is required').isURL().withMessage('callbackUrl must be a valid URL'),
  body('privateKey').optional().trim(),
  body('logoutUrl').optional().trim().isURL().withMessage('logoutUrl must be a valid URL'),
  body('nameIdFormat').optional().trim(),
  body('wantAssertionsSigned').optional().isBoolean().withMessage('wantAssertionsSigned must be a boolean'),
  body('wantResponseSigned').optional().isBoolean().withMessage('wantResponseSigned must be a boolean'),
];

const samlConfigUpdateValidation = [
  body('provider').optional().trim().notEmpty().withMessage('provider cannot be empty'),
  body('entityId').optional().trim().notEmpty().withMessage('entityId cannot be empty'),
  body('entryPoint').optional().trim().isURL().withMessage('entryPoint must be a valid URL'),
  body('cert').optional().trim().notEmpty().withMessage('cert cannot be empty'),
  body('callbackUrl').optional().trim().isURL().withMessage('callbackUrl must be a valid URL'),
  body('privateKey').optional().trim(),
  body('logoutUrl').optional().trim().isURL().withMessage('logoutUrl must be a valid URL'),
  body('nameIdFormat').optional().trim(),
  body('wantAssertionsSigned').optional().isBoolean().withMessage('wantAssertionsSigned must be a boolean'),
  body('wantResponseSigned').optional().isBoolean().withMessage('wantResponseSigned must be a boolean'),
];

// Create SAML configuration (admin only)
router.post('/saml/config', authMiddleware, adminMiddleware, samlConfigValidation, handleValidationErrors, asyncHandler(async (req: AuthRequest, res) => {
  const {
    provider,
    entityId,
    entryPoint,
    cert,
    privateKey,
    callbackUrl,
    logoutUrl,
    nameIdFormat,
    wantAssertionsSigned,
    wantResponseSigned
  } = req.body;

  const config = await prisma.sAMLConfig.create({
    data: {
      provider,
      entityId,
      entryPoint,
      cert,
      privateKey,
      callbackUrl,
      logoutUrl,
      nameIdFormat,
      wantAssertionsSigned,
      wantResponseSigned
    }
  });

  await logAudit({ actorId: req.user!.id, action: 'saml_config.create', targetId: config.id, targetType: 'saml_config', details: { provider }, req });

  logger.info(`[SAML] Configuration created by admin ${req.user!.id}: provider=${provider}`);

  return successResponse(res, {
    message: 'SAML configuration created',
    config: {
      id: config.id,
      provider: config.provider,
      entityId: config.entityId,
      isActive: config.isActive
    }
  });
}));

// Update SAML configuration (admin only)
router.patch('/saml/config/:id', authMiddleware, adminMiddleware, validateUUID('id'), samlConfigUpdateValidation, handleValidationErrors, asyncHandler(async (req: AuthRequest, res) => {
  const { id } = req.params;
  const updateData = req.body;

  const config = await prisma.sAMLConfig.update({
    where: { id },
    data: updateData
  });

  await logAudit({ actorId: req.user!.id, action: 'saml_config.update', targetId: id, targetType: 'saml_config', req });

  logger.info(`[SAML] Configuration updated by admin ${req.user!.id}: id=${id}`);

  return successResponse(res, {
    message: 'SAML configuration updated',
    config
  });
}));

// Delete SAML configuration (admin only)
router.delete('/saml/config/:id', authMiddleware, adminMiddleware, validateUUID('id'), handleValidationErrors, asyncHandler(async (req: AuthRequest, res) => {
  const { id } = req.params;

  await prisma.sAMLConfig.delete({ where: { id } });

  await logAudit({ actorId: req.user!.id, action: 'saml_config.delete', targetId: id, targetType: 'saml_config', req });

  logger.info(`[SAML] Configuration deleted by admin ${req.user!.id}: id=${id}`);

  return successResponse(res, { message: 'SAML configuration deleted' });
}));

// Get available SAML providers
router.get('/saml/providers', authMiddleware, asyncHandler(async (req, res) => {
  const providers = await prisma.sAMLConfig.findMany({
    where: { isActive: true },
    select: {
      id: true,
      provider: true,
      entryPoint: true
    }
  });

  return successResponse(res, providers);
}));

export default router;