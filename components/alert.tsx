import { XCircleIcon, XMarkIcon } from "@heroicons/react/24/solid";

export default function Alert({
  message,
  onClose,
}: {
  message: string;
  onClose?: () => void;
}) {
  return message ? (
    <div className="rounded-md bg-red-50 p-4 my-4">
      <div className="flex items-center">
        <div className="flex-shrink-0">
          <XCircleIcon className="h-5 w-5 text-red-400" aria-hidden="true" />
        </div>
        <div className="ml-3 flex-1">
          <h3 className="text-sm font-medium text-red-800">{message}</h3>
        </div>
        {onClose ? (
          <div className="ml-3 flex-shrink-0">
            <button
              type="button"
              className="inline-flex rounded-md bg-red-50 p-1 text-red-400 hover:bg-red-100 focus:outline-none"
              onClick={onClose}
              aria-label="Dismiss"
            >
              <XMarkIcon className="h-5 w-5" aria-hidden="true" />
            </button>
          </div>
        ) : (
          <></>
        )}
      </div>
    </div>
  ) : (
    <></>
  );
}
