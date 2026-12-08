import type { FlightUpdateTemplateData } from "../../modules/notification/template-data.interface";
import { FlightOperationalUpdateEmail } from "../emails";
import { sampleFlightUpdate } from "./preview-data";

export default function FlightOperationalUpdatePreview(props: {
  readonly data?: FlightUpdateTemplateData;
}) {
  return <FlightOperationalUpdateEmail data={props.data ?? sampleFlightUpdate} />;
}

FlightOperationalUpdatePreview.PreviewProps = {
  data: sampleFlightUpdate,
};
