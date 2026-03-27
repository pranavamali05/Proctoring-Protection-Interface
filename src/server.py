import cv2
import mediapipe as mp
# import requests

mp_face_detection = mp.solutions.face_detection

# Start Webcam Capture
cap = cv2.VideoCapture(0)
with mp_face_detection.FaceDetection(model_selection=0, min_detection_confidence=0.5) as face_detection:
    while cap.isOpened():
        success, image = cap.read()
        if not success:
            print("Ignoring empty camera frame.")
            continue

        image_rgb = cv2.cvtColor(image, cv2.COLOR_BGR2RGB)
        results = face_detection.process(image_rgb)

        if results.detections:
            h, w, _ = image.shape
            for detection in results.detections:
                bbox = detection.location_data.relative_bounding_box
                x, y, w_box, h_box = (
                    int(bbox.xmin * w), int(bbox.ymin * h),
                    int(bbox.width * w), int(bbox.height * h)
                )
                
                # Get Nose Tip Position
                nose_tip = mp_face_detection.get_key_point(detection, mp_face_detection.FaceKeyPoint.NOSE_TIP)
                nose_x, nose_y = int(nose_tip.x * w), int(nose_tip.y * h)
                
                # Compute Face Center
                face_center_x, face_center_y = x + w_box // 2, y + h_box // 2
                x_offset = nose_x - face_center_x
                y_offset = nose_y - face_center_y
                
                threshold_x = w_box * 0.1
                threshold_y = h_box * 0.1
                direction = "Center"
                if x_offset > threshold_x:
                    direction = "Left"
                elif x_offset < -threshold_x:
                    direction = "Right"
                if y_offset > threshold_y:
                    direction += ", Down"
                elif y_offset < -threshold_y:
                    direction += ", Up"
                
                # Send movement data to Express.js server
                try:
                    requests.post("http://localhost:5000/movement", json={"direction": direction})
                except requests.exceptions.RequestException as e:
                    print("Error sending data to server:", e)

        cv2.imshow("Head Movement Detection", image)
        if cv2.waitKey(5) & 0xFF == 27:
            break

cap.release()
cv2.destroyAllWindows()
