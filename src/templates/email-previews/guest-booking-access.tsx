import type { GuestBookingAccessEmailProps } from "../emails";
import { GuestBookingAccessEmail } from "../emails";

export default function GuestBookingAccessPreview(props: Partial<GuestBookingAccessEmailProps>) {
  return <GuestBookingAccessEmail {...GuestBookingAccessPreview.PreviewProps} {...props} />;
}

GuestBookingAccessPreview.PreviewProps = {
  recipientName: "Ngozi Okafor",
  bookingReference: "TRP-8F2K9Q",
  accessUrl: "https://tripdly.com/bookings/guest?token=sample-token",
  expiresInMinutes: 15,
};
