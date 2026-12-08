import type { RefundStatusTemplateData } from "../../modules/notification/template-data.interface";
import { RefundStatusEmail } from "../emails";
import { sampleRefundStatus } from "./preview-data";

export default function RefundStatusPreview(props: { readonly data?: RefundStatusTemplateData }) {
  return <RefundStatusEmail data={props.data ?? sampleRefundStatus} />;
}

RefundStatusPreview.PreviewProps = {
  data: sampleRefundStatus,
};
