import type { AuthOTPEmailProps } from "../emails";
import { AuthOTPEmail } from "../emails";

export default function AuthOTPPreview(props: Partial<AuthOTPEmailProps>) {
  return <AuthOTPEmail {...AuthOTPPreview.PreviewProps} {...props} />;
}

AuthOTPPreview.PreviewProps = {
  otp: "739105",
};
