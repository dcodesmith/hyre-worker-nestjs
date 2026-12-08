import type { PayoutStatusTemplateData } from "../../modules/notification/template-data.interface";
import { PayoutStatusEmail } from "../emails";
import { samplePayoutStatus } from "./preview-data";

export default function PayoutStatusPreview(props: { readonly data?: PayoutStatusTemplateData }) {
  return <PayoutStatusEmail data={props.data ?? samplePayoutStatus} />;
}

PayoutStatusPreview.PreviewProps = {
  data: samplePayoutStatus,
};
