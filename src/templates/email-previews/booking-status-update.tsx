import type { BookingStatusUpdateEmailProps } from "../emails";
import { BookingStatusUpdateEmail } from "../emails";
import { sampleBookingStatusWithReview } from "./preview-data";

export default function BookingStatusUpdatePreview(props: Partial<BookingStatusUpdateEmailProps>) {
  return <BookingStatusUpdateEmail {...BookingStatusUpdatePreview.PreviewProps} {...props} />;
}

BookingStatusUpdatePreview.PreviewProps = {
  booking: sampleBookingStatusWithReview,
};
