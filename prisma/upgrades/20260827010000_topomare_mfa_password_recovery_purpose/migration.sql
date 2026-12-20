ALTER TABLE "TopomareMfaWhatsappReceipt"
DROP CONSTRAINT "TopomareMfaWhatsappReceipt_purpose_check";

ALTER TABLE "TopomareMfaWhatsappReceipt"
ADD CONSTRAINT "TopomareMfaWhatsappReceipt_purpose_check"
CHECK (
  "purpose" IN (
    'TOPOMARE_LOGIN_OTP',
    'TOPOMARE_PASSWORD_RECOVERY_OTP'
  )
);
