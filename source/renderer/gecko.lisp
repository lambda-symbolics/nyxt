;;;; SPDX-FileCopyrightText: Atlas Engineer LLC
;;;; SPDX-License-Identifier: BSD-3-Clause

(nyxt:define-package :nyxt/renderer/gecko
  (:documentation "A renderer that controls Firefox over a Unix socket.
Firefox loads the bridge in source/renderer/gecko/bridge. Nyxt windows are
Firefox windows. Page buffers are Firefox tabs. The status, message and prompt
buffers are browser elements under the page of their window."))
(in-package :nyxt/renderer/gecko)

(define-class gecko-renderer (renderer)
  ((name "Gecko"))
  (:export-class-name-p t)
  (:export-accessor-names-p t)
  (:export-predicate-name-p t)
  (:metaclass user-class)
  (:documentation "The renderer that uses Firefox as the web engine."))

(setf nyxt::*renderer* (make-instance 'gecko-renderer))
(pushnew :nyxt-gecko *features*)

(defmethod install ((renderer gecko-renderer))
  (flet ((set-superclasses (renderer-class-sym+superclasses)
           (closer-mop:ensure-finalized
            (closer-mop:ensure-class (first renderer-class-sym+superclasses)
                                     :direct-superclasses (rest renderer-class-sym+superclasses)
                                     :metaclass 'interface-class))))
    (mapc #'set-superclasses '((renderer-browser gecko-browser)
                               (renderer-scheme gecko-scheme)
                               (renderer-window gecko-window)
                               (renderer-buffer gecko-buffer)
                               (nyxt/mode/download:renderer-download gecko-download)
                               (nyxt/mode/user-script:renderer-user-style gecko-user-style)
                               (nyxt/mode/user-script:renderer-user-script gecko-user-script)))))

(defmethod uninstall ((renderer gecko-renderer))
  (flet ((remove-superclasses (renderer-class-sym)
           (closer-mop:ensure-finalized
            (closer-mop:ensure-class renderer-class-sym
                                     :direct-superclasses '()
                                     :metaclass 'interface-class))))
    (mapc #'remove-superclasses '(renderer-browser
                                  renderer-scheme
                                  renderer-window
                                  renderer-buffer
                                  nyxt/mode/download:renderer-download
                                  nyxt/mode/user-script:renderer-user-style
                                  nyxt/mode/user-script:renderer-user-script))))

;;; JSON

(defun write-json-string (string stream)
  "Write STRING to STREAM as a JSON string."
  (write-char #\" stream)
  (loop for char across string
        for code = (char-code char)
        do (case char
             (#\" (write-string "\\\"" stream))
             (#\\ (write-string "\\\\" stream))
             (t (if (< code 32)
                    (format stream "\\u~4,'0x" code)
                    (write-char char stream)))))
  (write-char #\" stream))

(defun write-json (value stream)
  "Write VALUE to STREAM as JSON.
T is written as true and :FALSE as false. NIL and :NULL are written as null.
Property lists that have keyword keys are written as objects. Other lists and
vectors are written as arrays."
  (cond
    ((eq value t) (write-string "true" stream))
    ((eq value :false) (write-string "false" stream))
    ((or (null value) (eq value :null)) (write-string "null" stream))
    ((stringp value) (write-json-string value stream))
    ((integerp value) (format stream "~d" value))
    ((realp value) (format stream "~f" (coerce value 'double-float)))
    ((and (consp value) (keywordp (first value)))
     (write-char #\{ stream)
     (loop for (key item) on value by #'cddr
           for first = t then nil
           unless first
             do (write-char #\, stream)
           do (write-json-string (string-downcase (symbol-name key)) stream)
              (write-char #\: stream)
              (write-json item stream))
     (write-char #\} stream))
    ((typep value 'sequence)
     (write-char #\[ stream)
     (let ((first t))
       (map nil (lambda (item)
                  (unless first
                    (write-char #\, stream))
                  (setf first nil)
                  (write-json item stream))
            value))
     (write-char #\] stream))
    (t (write-json-string (princ-to-string value) stream))))

(defun field (message name)
  "Return the value of the field NAME of MESSAGE, a decoded JSON object.
JSON null values are returned as NIL."
  (let ((value (gethash name message)))
    (if (eq value :null) nil value)))

;;; Connection

(define-condition gecko-error (error)
  ((message :initarg :message :reader gecko-error-message))
  (:report (lambda (condition stream)
             (format stream "Firefox: ~a" (gecko-error-message condition))))
  (:documentation "The condition signalled when a request to Firefox fails."))

(defstruct (waiter (:constructor make-waiter ()))
  "The state of a request to Firefox.
A thread waits on it until the answer arrives."
  (lock (bt:make-lock "nyxt-gecko waiter"))
  (condition (bt:make-condition-variable))
  (done-p nil)
  (value nil)
  (error nil))

(defstruct (connection (:constructor %make-connection))
  "The connection to the bridge that runs in Firefox."
  socket
  input
  output
  (write-lock (bt:make-lock "nyxt-gecko write"))
  (next-id 0)
  (waiters (make-hash-table))
  (waiters-lock (bt:make-lock "nyxt-gecko waiters"))
  (open-p t)
  reader-thread)

(defvar *connection* nil
  "The connection to Firefox, or NIL before Firefox connects.")

(defvar *call-timeout* 10
  "The number of seconds that `call' waits for the answer of Firefox.")

(defvar *events* (lparallel.queue:make-queue)
  "The queue of events sent by Firefox.
The events are handled in order by a single thread.")

(defvar *inputs* (lparallel.queue:make-queue)
  "The queue of key, button and scroll requests sent by Firefox.")

(defun send-message (connection message)
  "Write MESSAGE, a property list, as one JSON line to CONNECTION."
  (let ((line (with-output-to-string (stream)
                (write-json message stream))))
    (bt:with-lock-held ((connection-write-lock connection))
      (unless (connection-open-p connection)
        (error 'gecko-error :message "The connection is closed."))
      (handler-case
          (let ((output (connection-output connection)))
            (write-string line output)
            (write-char #\Newline output)
            (finish-output output))
        (error (condition)
          (error 'gecko-error :message (princ-to-string condition)))))))

(defun call (op &rest arguments &key (timeout *call-timeout*) &allow-other-keys)
  "Send the request OP to Firefox and return the value of the answer.
OP is a keyword such as :BUFFER-LOAD. ARGUMENTS are the fields of the request.
Signal `gecko-error' if Firefox answers with an error or if no answer arrives
within TIMEOUT seconds."
  (let ((connection *connection*)
        (arguments (alex:remove-from-plist arguments :timeout)))
    (unless (and connection (connection-open-p connection))
      (error 'gecko-error :message "Firefox is not connected."))
    (when (eq (bt:current-thread) (connection-reader-thread connection))
      (error 'gecko-error :message "The reader thread cannot wait for an answer."))
    (let ((waiter (make-waiter))
          (id nil))
      (bt:with-lock-held ((connection-waiters-lock connection))
        (setf id (incf (connection-next-id connection))
              (gethash id (connection-waiters connection)) waiter))
      (unwind-protect
           (progn
             (send-message connection
                           (list* :id id :op (string-downcase (symbol-name op)) arguments))
             (let ((deadline (+ (get-internal-real-time)
                                (* timeout internal-time-units-per-second))))
               (bt:with-lock-held ((waiter-lock waiter))
                 (loop until (waiter-done-p waiter)
                       do (let ((remaining (/ (- deadline (get-internal-real-time))
                                              internal-time-units-per-second)))
                            (when (<= remaining 0)
                              (error 'gecko-error
                                     :message (format nil "No answer to ~a." op)))
                            (bt:condition-wait (waiter-condition waiter)
                                               (waiter-lock waiter)
                                               :timeout remaining)))))
             (when (waiter-error waiter)
               (error 'gecko-error :message (waiter-error waiter)))
             (waiter-value waiter))
        (bt:with-lock-held ((connection-waiters-lock connection))
          (remhash id (connection-waiters connection)))))))

(defun call* (op &rest arguments)
  "Like `call', but return NIL instead of signalling `gecko-error'."
  (handler-case (apply #'call op arguments)
    (gecko-error (condition)
      (log:debug "~(~a~) failed: ~a" op condition)
      nil)))

(defun notify (op &rest arguments)
  "Send the request OP to Firefox without waiting for the answer."
  (when-let ((connection *connection*))
    (handler-case
        (send-message connection
                      (list* :id (bt:with-lock-held ((connection-waiters-lock connection))
                                   (incf (connection-next-id connection)))
                             :op (string-downcase (symbol-name op))
                             arguments))
      (gecko-error (condition)
        (log:debug "~(~a~) failed: ~a" op condition)))))

(defun finish-waiter (waiter &key value error)
  "Store VALUE and ERROR in WAITER. Wake the thread that waits on WAITER."
  (bt:with-lock-held ((waiter-lock waiter))
    (setf (waiter-value waiter) value
          (waiter-error waiter) error
          (waiter-done-p waiter) t)
    (bt:condition-notify (waiter-condition waiter))))

(defun answer (connection id value)
  "Send VALUE over CONNECTION as the answer to the request ID of Firefox."
  (handler-case (send-message connection (list :reply id :value value))
    (gecko-error (condition)
      (log:debug "Cannot answer request ~a: ~a" id condition))))

(defun receive (connection message)
  "Handle MESSAGE, a decoded JSON object sent by Firefox."
  (multiple-value-bind (id reply-p) (gethash "reply" message)
    (cond
      (reply-p
       (when-let ((waiter (bt:with-lock-held ((connection-waiters-lock connection))
                            (gethash id (connection-waiters connection)))))
         (multiple-value-bind (error error-p) (gethash "error" message)
           (if error-p
               (finish-waiter waiter :error (princ-to-string error))
               (finish-waiter waiter :value (field message "value"))))))
      ((field message "event")
       (lparallel.queue:push-queue message *events*))
      ((equal (field message "op") "scheme")
       (run-thread "gecko scheme"
         (answer connection (field message "id")
                 (list :body (scheme-content (field message "url"))))))
      ((field message "op")
       (lparallel.queue:push-queue message *inputs*)))))

(defun read-messages (connection)
  "Read and handle the messages of CONNECTION until Firefox closes it."
  (unwind-protect
       (handler-case
           (loop for line = (read-line (connection-input connection) nil nil)
                 while line
                 unless (uiop:emptyp line)
                   do (handler-case (receive connection (njson:decode line))
                        (error (condition)
                          (log:warn "Cannot handle a message from Firefox: ~a" condition))))
         (error (condition)
           (log:warn "The connection to Firefox failed: ~a" condition)))
    (connection-closed connection)))

(defun connection-closed (connection)
  "Mark CONNECTION as closed and fail the requests that wait for an answer.
Quit Nyxt if it is still running."
  (bt:with-lock-held ((connection-write-lock connection))
    (setf (connection-open-p connection) nil))
  (let ((waiters (bt:with-lock-held ((connection-waiters-lock connection))
                   (prog1 (alex:hash-table-values (connection-waiters connection))
                     (clrhash (connection-waiters connection))))))
    (dolist (waiter waiters)
      (finish-waiter waiter :error "Firefox closed the connection.")))
  (ignore-errors (sb-bsd-sockets:socket-close (connection-socket connection)))
  (lparallel.queue:push-queue :stop *events*)
  (lparallel.queue:push-queue :stop *inputs*)
  (when (and *browser* (slot-value *browser* 'nyxt::ready-p))
    (log:info "Firefox exited. Quitting Nyxt.")
    (run-thread "gecko quit"
      (nyxt:quit))))

;;; Handles

(defvar *buffers* (make-hash-table :test 'equal :synchronized t)
  "A table of Nyxt buffers associated with their handles in the bridge.
The handles of prompt views are associated with their windows.")

(defvar *windows* (make-hash-table :test 'equal :synchronized t)
  "A table of Nyxt windows associated with their handles in the bridge.")

(defvar *adopted-buffer* nil
  "The handle of a Firefox tab, or NIL.
The next page buffer is made for that tab instead of a new tab.")

(defvar *adopted-window* nil
  "The handle of a Firefox window, or NIL.
The next window is made for that Firefox window instead of a new one.")

(defun handle-buffer (handle)
  "Return the buffer associated with HANDLE.
If HANDLE belongs to a prompt view, return the current prompt buffer of the
window of that view."
  (let ((object (and handle (gethash handle *buffers*))))
    (if (typep object 'window)
        (current-prompt-buffer object)
        object)))

(defun safe-uri (string)
  "Parse STRING as a `quri:uri'. Return an empty URI if STRING is malformed."
  (handler-case (quri:uri (or string ""))
    (quri:uri-error () (quri:uri ""))))

;;; Browser

(define-class gecko-browser ()
  ((firefox-program
    (or (uiop:getenv "NYXT_GECKO_FIREFOX")
        "/usr/local/lib/nyxt-gecko/firefox")
    :type string
    :documentation "The path of the Firefox executable that has the bridge installed.
The default is the value of the environment variable NYXT_GECKO_FIREFOX if it
is set.")
   (firefox-arguments
    '()
    :type (list-of string)
    :documentation "A list of extra command line arguments of Firefox.")
   (profile-directory
    (uiop:xdg-data-home "nyxt/gecko-profile/")
    :type pathname
    :documentation "The Firefox profile used by Nyxt.")
   (firefox-log
    (uiop:xdg-data-home "nyxt/gecko.log")
    :type pathname
    :documentation "The file that the output of Firefox is written to.")
   (startup-timeout
    60
    :type integer
    :documentation "The number of seconds that Nyxt waits for Firefox to connect.")
   (process
    nil
    :type t
    :export nil
    :documentation "The Firefox process, or NIL."))
  (:export-class-name-p t)
  (:export-accessor-names-p t)
  (:metaclass user-class)
  (:documentation "The browser class of the Gecko renderer."))

(defun socket-path ()
  "Return a path for the socket that Firefox connects to."
  (format nil "~a/nyxt-gecko-~a.socket"
          (string-right-trim "/" (or (uiop:getenv "XDG_RUNTIME_DIR") "/tmp"))
          (sb-unix:unix-getpid)))

(defun theme-json (theme)
  "Return THEME as a JSON string in the form that is read by the bridge."
  (with-output-to-string (stream)
    (write-json (list :dark (if (theme:dark-p theme) t :false)
                      :square-corners (if (theme:rounded-corners-p theme) :false t)
                      :font-family (theme:font-family theme)
                      :font-size (theme:ui-font-size theme)
                      :colors (list :background (theme:background-color theme)
                                    :text (theme:on-background-color theme)
                                    :accent (theme:action-color theme)
                                    :on-accent (theme:on-action-color theme)
                                    :border (theme:primary-color theme)))
                stream)))

(defun launch-firefox (browser path)
  "Start Firefox for BROWSER.
Pass PATH to the bridge in the environment variable NYXT_GECKO_SOCKET. Pass
the theme of BROWSER in the environment variable NYXT_GECKO_THEME. Pass the
product token of Nyxt, see `user-agent-product', in the environment variable
NYXT_GECKO_USER_AGENT_PRODUCT."
  (let ((profile (profile-directory browser))
        (log (firefox-log browser)))
    (ensure-directories-exist profile :mode #o700)
    (ensure-directories-exist log)
    (log:info "Starting ~a with the profile ~a." (firefox-program browser) profile)
    (setf (process browser)
          (sb-ext:run-program
           (firefox-program browser)
           (append (list "--no-remote"
                         "--profile" (uiop:native-namestring profile)
                         "--name" "nyxt"
                         "--class" "nyxt")
                   (firefox-arguments browser))
           :environment (list* (format nil "NYXT_GECKO_SOCKET=~a" path)
                               (format nil "NYXT_GECKO_THEME=~a" (theme-json (theme browser)))
                               (format nil "NYXT_GECKO_USER_AGENT_PRODUCT=~a"
                                       (user-agent-product))
                               (remove-if (lambda (entry)
                                            (or (str:starts-with-p "NYXT_GECKO_SOCKET=" entry)
                                                (str:starts-with-p "NYXT_GECKO_THEME=" entry)
                                                (str:starts-with-p "NYXT_GECKO_USER_AGENT_PRODUCT=" entry)))
                                          (sb-ext:posix-environ)))
           :search nil
           :wait nil
           :input nil
           :output (uiop:native-namestring log)
           :if-output-exists :supersede
           :error :output))))

(defun accept-firefox (browser server)
  "Wait for Firefox to connect to SERVER and return the connection."
  (loop with deadline = (+ (get-internal-real-time)
                           (* (startup-timeout browser) internal-time-units-per-second))
        until (sb-sys:wait-until-fd-usable
               (sb-bsd-sockets:socket-file-descriptor server) :input 0.5)
        do (unless (sb-ext:process-alive-p (process browser))
             (error "Firefox exited before it connected. See ~a."
                    (firefox-log browser)))
           (when (> (get-internal-real-time) deadline)
             (error "Firefox did not connect within ~a seconds."
                    (startup-timeout browser))))
  (let* ((client (sb-bsd-sockets:socket-accept server))
         (fd (sb-bsd-sockets:socket-file-descriptor client)))
    (%make-connection
     :socket client
     :input (sb-sys:make-fd-stream fd :input t :buffering :full
                                      :external-format '(:utf-8 :replacement #\?)
                                      :name "Firefox input")
     :output (sb-sys:make-fd-stream fd :output t :buffering :full
                                       :external-format :utf-8
                                       :name "Firefox output"))))

(defun connect-firefox (browser)
  "Start Firefox for BROWSER and wait until the first Firefox window has started.
Set `*connection*' and start the threads that handle the messages of Firefox.
Return the connection."
  (let ((path (socket-path))
        (server (make-instance 'sb-bsd-sockets:local-socket :type :stream)))
    (uiop:delete-file-if-exists path)
    (unwind-protect
         (progn
           (sb-bsd-sockets:socket-bind server path)
           (isys:chmod path #o600)
           (sb-bsd-sockets:socket-listen server 1)
           (launch-firefox browser path)
           (let* ((connection (accept-firefox browser server))
                  (hello (njson:decode (read-line (connection-input connection)))))
             (unless (equal (field hello "event") "hello")
               (error "Firefox sent ~s instead of hello." hello))
             (setf *events* (lparallel.queue:make-queue)
                   *inputs* (lparallel.queue:make-queue)
                   *connection* connection)
             (setf (connection-reader-thread connection)
                   (bt:make-thread (lambda () (read-messages connection))
                                   :name "nyxt gecko reader"))
             (bt:make-thread #'handle-events :name "nyxt gecko events")
             (bt:make-thread (lambda () (handle-inputs connection))
                             :name "nyxt gecko input")
             connection))
      ;; Only one connection is accepted. The socket is closed and deleted
      ;; afterwards.
      (ignore-errors (sb-bsd-sockets:socket-close server))
      (uiop:delete-file-if-exists path))))

(defvar *exit-lock* (bt:make-lock "nyxt-gecko exit"))
(defvar *exit-requested-p* nil)

(defun request-exit (browser)
  "Quit Nyxt in a new thread.
Then stop Firefox with SIGTERM if it is still running 5 seconds later. Do
nothing if an exit was already requested."
  (bt:with-lock-held (*exit-lock*)
    (when *exit-requested-p*
      (return-from request-exit nil))
    (setf *exit-requested-p* t))
  ;; Read the process before quitting, because `nyxt:quit' removes the
  ;; renderer classes from BROWSER.
  (let ((process (process browser)))
    (bt:make-thread
     (lambda ()
       (ignore-errors (nyxt:quit))
       (when (and process (sb-ext:process-alive-p process))
         (sleep 5)
         (when (sb-ext:process-alive-p process)
           (ignore-errors (sb-ext:process-kill process sb-unix:sigterm)))))
     :name "nyxt gecko shutdown")))

(defun install-exit-signals (browser)
  "Install handlers for SIGINT and SIGTERM that quit Nyxt and Firefox."
  (flet ((shutdown (&rest ignored)
           (declare (ignore ignored))
           (request-exit browser)))
    (sb-sys:enable-interrupt sb-unix:sigint #'shutdown)
    (sb-sys:enable-interrupt sb-unix:sigterm #'shutdown)))

(defmethod ffi-initialize ((browser gecko-browser) urls startup-timestamp)
  (declare (ignore urls startup-timestamp))
  (setf *exit-requested-p* nil)
  (connect-firefox browser)
  (call :register-schemes :schemes (alex:hash-table-keys nyxt::*schemes*))
  (call* :watch-downloads)
  (install-exit-signals browser)
  (call-next-method)
  (unless nyxt::*run-from-repl-p*
    (sb-ext:process-wait (process browser))
    ;; `quit' saves the state of Nyxt after Firefox is gone.
    (loop repeat 100
          while *browser*
          do (sleep 0.1))
    (uiop:quit (nyxt:exit-code browser) nil)))

(defmethod ffi-kill-browser ((browser gecko-browser))
  (notify :quit))

(defmethod ffi-clear-cache ((browser gecko-browser))
  (call* :clear-cache))

(defmethod ffi-window-active ((browser gecko-browser))
  (or (let ((handle (call* :window-active)))
        (and handle (gethash handle *windows*)))
      (call-next-method)))

;;; Schemes

(define-class gecko-scheme ()
  ()
  (:export-class-name-p t)
  (:export-accessor-names-p t)
  (:metaclass user-class)
  (:documentation "The scheme class of the Gecko renderer."))

(defmethod ffi-register-custom-scheme ((scheme gecko-scheme))
  (call* :register-schemes :schemes (list (name scheme))))

(defun body-base64 (body)
  "Return BODY as a base64 string. BODY is a string, an octet vector or NIL."
  (cl-base64:usb8-array-to-base64-string
   (etypecase body
     (null (make-array 0 :element-type '(unsigned-byte 8)))
     (string (sb-ext:string-to-octets body :external-format :utf-8))
     (vector (coerce body '(simple-array (unsigned-byte 8) (*)))))))

(defun scheme-content (url)
  "Return the content of URL as a base64 string.
The content is produced by the callback of the scheme of URL."
  (let* ((name (subseq url 0 (or (position #\: url) 0)))
         (callbacks (gethash name nyxt::*schemes*)))
    (body-base64
     (handler-case
         (if (first callbacks)
             (values (funcall (first callbacks) url))
             "")
       (error (condition)
         (when (second callbacks)
           (ignore-errors (funcall (second callbacks) condition)))
         (values (error-help "Scheme error" (princ-to-string condition))))))))

;;; Buffers

(define-class gecko-buffer ()
  ((handle
    nil
    :type (or null string)
    :export nil
    :documentation "The handle of the browser element of this buffer in the bridge.")
   (modifier-plist
    '(:shift "shift"
      :control "control"
      :alt "meta"
      :meta "super")
    :type list
    :documentation "A property list that maps the modifier keys of Firefox to the
modifier names of Nyxt. Modifier keys can be remapped by changing the value.")
   (set-height
    nil
    :type (or null integer)
    :export nil
    :documentation "The height that was last requested for this buffer.")
   (user-styles
    '()
    :type list
    :export nil
    :documentation "A list of the user styles applied to this buffer.")
   (user-scripts
    '()
    :type list
    :export nil
    :documentation "A list of the user scripts run in this buffer."))
  (:export-class-name-p t)
  (:export-accessor-names-p t)
  (:metaclass user-class)
  (:documentation "The buffer class of the Gecko renderer."))

(defun page-buffer-p (buffer)
  "Return non-nil if BUFFER is shown in a Firefox tab."
  (not (typep buffer '(or prompt-buffer status-buffer message-buffer panel-buffer))))

(defmacro with-handle ((handle buffer &optional default) &body body)
  "Run BODY with HANDLE bound to the handle of BUFFER.
Return DEFAULT if BUFFER has no handle."
  `(let ((,handle (handle ,buffer)))
     (if ,handle
         (progn ,@body)
         ,default)))

(defmacro with-page ((handle buffer &optional default) &body body)
  "Run BODY with HANDLE bound to the handle of BUFFER.
If BUFFER is a live page buffer without a Firefox tab, make the tab first.
Return DEFAULT if BUFFER has no handle afterwards."
  `(let ((,handle (ensure-handle ,buffer)))
     (if ,handle
         (progn ,@body)
         ,default)))

(defun register-buffer (buffer handle)
  "Associate BUFFER with HANDLE."
  (setf (handle buffer) handle
        (gethash handle *buffers*) buffer))

(defun buffer-handle-name (buffer)
  "Return the bridge handle for BUFFER. The handle is made from the ID of BUFFER."
  (format nil "n~a" (id buffer)))

(defvar *page-lock* (bt:make-recursive-lock "nyxt-gecko page")
  "The lock that is held while the tab of a page buffer is made.")

(defun ensure-handle (buffer)
  "Return the handle of BUFFER.
If BUFFER is a live page buffer without a tab, make a Firefox tab for it first.
If BUFFER is a panel without a view, make the view of the panel first.
Buffers that are not in the browser, such as the placeholder buffer of a new
window, do not get a tab. Return NIL if BUFFER has no tab and no tab can be
made."
  (or (handle buffer)
      (when (panel-buffer-p buffer)
        (make-panel-view buffer))
      (when (and (page-buffer-p buffer)
                 *browser*
                 (not (nyxt::dead-buffer-p buffer)))
        (bt:with-recursive-lock-held (*page-lock*)
          (or (handle buffer)
              (let ((handle (buffer-handle-name buffer))
                    (window (current-window t)))
                (register-buffer buffer handle)
                (handler-case
                    (progn
                      (call :buffer-make
                            :kind "page"
                            :handle handle
                            :window (and window (handle window))
                            :url "about:blank"
                            :background t)
                      handle)
                  (gecko-error (condition)
                    (remhash handle *buffers*)
                    (setf (handle buffer) nil)
                    (log:warn "Cannot make a tab for ~a: ~a" buffer condition)
                    nil))))))))

(defun make-panel-view (panel)
  "Make the browser element of PANEL beside the page of the window of PANEL.
The element is on the side of PANEL and has the width of PANEL. Return the
handle of PANEL, or NIL if PANEL has no window or the element cannot be made."
  (let ((window (window panel)))
    (when (and window (handle window) (not (nyxt::dead-buffer-p panel)))
      (bt:with-recursive-lock-held (*page-lock*)
        (or (handle panel)
            (let ((handle (buffer-handle-name panel)))
              (register-buffer panel handle)
              (handler-case
                  (progn
                    (call :buffer-make
                          :kind "panel"
                          :handle handle
                          :window (handle window)
                          :side (string-downcase (nyxt::side panel))
                          :width (nyxt::width panel))
                    handle)
                (gecko-error (condition)
                  (remhash handle *buffers*)
                  (setf (handle panel) nil)
                  (log:warn "Cannot make a view for ~a: ~a" panel condition)
                  nil))))))))

(defun make-view (buffer window kind)
  "Make the browser element of BUFFER under the page of WINDOW.
KIND is \"status\" or \"message\"."
  (let ((handle (buffer-handle-name buffer))
        (height (or (set-height buffer) (height buffer) 0)))
    (register-buffer buffer handle)
    (call :buffer-make :kind kind :window (handle window) :handle handle)
    (call :buffer-set-height :buffer handle :height height)
    (setf (set-height buffer) height)))

(defmethod customize-instance :after ((buffer gecko-buffer) &key &allow-other-keys)
  (ffi-buffer-initialize-foreign-object buffer))

(defmethod ffi-buffer-initialize-foreign-object ((buffer gecko-buffer))
  (unless (handle buffer)
    (typecase buffer
      (prompt-buffer
       ;; Every prompt of a window is shown in the prompt view of the window.
       (when-let ((window (window buffer)))
         (setf (handle buffer) (prompt-view window))))
      ((or status-buffer message-buffer)
       ;; The views of these buffers are made together with their window.
       nil)
      (panel-buffer
       ;; The view of a panel is made when the panel is first shown, because
       ;; the window and the side of the panel are known then.
       nil)
      (t
       ;; If Firefox opened a tab for this buffer, associate the buffer with
       ;; that tab. Other page buffers get a tab later in `ensure-handle'.
       (when-let ((adopted (shiftf *adopted-buffer* nil)))
         (register-buffer buffer adopted)))))
  buffer)

(defmethod ffi-buffer-delete ((buffer gecko-buffer))
  (with-handle (handle buffer)
    (setf (handle buffer) nil)
    (remhash handle *buffers*)
    (call* :buffer-delete :buffer handle)))

(defmethod ffi-buffer-delete ((buffer prompt-buffer))
  ;; The prompt view is kept for the next prompt of the window. It is hidden
  ;; by setting the height to 0 if no prompt is active.
  (when (and (window buffer)
             (not (nyxt::active-prompt-buffers (window buffer))))
    (setf (ffi-height buffer) 0)))

(defmethod ffi-buffer-url ((buffer gecko-buffer))
  (with-handle (handle buffer (quri:uri ""))
    (safe-uri (call* :buffer-url :buffer handle))))

(defmethod ffi-buffer-title ((buffer gecko-buffer))
  (with-handle (handle buffer "")
    (or (call* :buffer-title :buffer handle) "")))

(defmethod ffi-buffer-load ((buffer gecko-buffer) url)
  (when (web-buffer-p buffer)
    (setf (nyxt::status buffer) :loading))
  (with-page (handle buffer)
    (call* :buffer-load :buffer handle :url (render-url url))))

(defmethod ffi-buffer-reload ((buffer gecko-buffer))
  (with-page (handle buffer)
    (call* :buffer-reload :buffer handle))
  buffer)

(defmethod ffi-buffer-load-alternate-html ((buffer gecko-buffer) html-content content-url url)
  (declare (ignore content-url url))
  (with-page (handle buffer)
    (call* :buffer-load-html :buffer handle :html html-content)))

(defmethod ffi-buffer-navigate-backwards ((buffer gecko-buffer))
  (with-handle (handle buffer)
    (call* :buffer-back :buffer handle)))

(defmethod ffi-buffer-navigate-forwards ((buffer gecko-buffer))
  (with-handle (handle buffer)
    (call* :buffer-forward :buffer handle)))

(defun javascript-with-parenscript-register (javascript)
  "Return JAVASCRIPT preceded by a declaration of __PS_MV_REG.
Code generated by Parenscript assigns that variable if a call returns one value.
In strict mode, the assignment throws an error if it is the first use of the
variable."
  (uiop:strcat "var __PS_MV_REG;" javascript))

(defmethod ffi-buffer-evaluate-javascript ((buffer gecko-buffer) javascript
                                           &optional world-name)
  (declare (ignore world-name))
  (with-page (handle buffer)
    (handler-case
        (let ((json (call :buffer-eval
                          :buffer handle
                          :code (javascript-with-parenscript-register javascript))))
          (when (stringp json)
            (cl-json:decode-json-from-string json)))
      (gecko-error (condition)
        (log:debug "JavaScript failed in ~a: ~a" buffer condition)
        nil))))

(defmethod ffi-buffer-evaluate-javascript-async ((buffer gecko-buffer) javascript
                                                 &optional world-name)
  (declare (ignore world-name))
  (with-page (handle buffer)
    (notify :buffer-eval
            :buffer handle
            :code (javascript-with-parenscript-register javascript))))

(defmethod ffi-focus-buffer ((buffer gecko-buffer))
  (with-page (handle buffer)
    (call* :buffer-focus :buffer handle))
  buffer)

(defmethod ffi-focused-p ((buffer gecko-buffer))
  (with-handle (handle buffer)
    (call* :buffer-focused-p :buffer handle)))

(defmethod ffi-buffer-geometry ((buffer gecko-buffer))
  (with-handle (handle buffer)
    (let ((rectangle (call* :buffer-geometry :buffer handle)))
      (when (and rectangle (= (length rectangle) 4))
        (map 'list #'round rectangle)))))

(defmethod ffi-height ((buffer gecko-buffer))
  (if (page-buffer-p buffer)
      (or (fourth (ffi-buffer-geometry buffer)) 0)
      (or (set-height buffer) 0)))

(defmethod (setf ffi-height) ((height integer) (buffer gecko-buffer))
  (setf (set-height buffer) height)
  (unless (page-buffer-p buffer)
    (with-handle (handle buffer)
      (call* :buffer-set-height :buffer handle :height height)))
  height)

(defmethod ffi-buffer-set-background-color ((buffer gecko-buffer) color)
  (with-handle (handle buffer)
    (call* :buffer-set-background-color :buffer handle :color color)))

(defmethod ffi-width ((buffer gecko-buffer))
  (or (third (ffi-buffer-geometry buffer)) 0))

(defmethod ffi-buffer-zoom-ratio ((buffer gecko-buffer))
  (with-handle (handle buffer 1.0)
    (or (call* :buffer-zoom :buffer handle) 1.0)))

(defmethod (setf ffi-buffer-zoom-ratio) (value (buffer gecko-buffer))
  (with-page (handle buffer)
    (call* :buffer-set-zoom :buffer handle :ratio value))
  value)

(defmethod ffi-buffer-sound-enabled-p ((buffer gecko-buffer))
  (with-handle (handle buffer t)
    (not (call* :buffer-muted :buffer handle))))

(defmethod (setf ffi-buffer-sound-enabled-p) (value (buffer gecko-buffer))
  (with-page (handle buffer)
    (call* :buffer-set-muted :buffer handle :value (if value :false t)))
  value)

(defmethod ffi-buffer-download ((buffer gecko-buffer) url)
  (call* :buffer-download :url (render-url url)))

(defmethod ffi-inspector-show ((buffer gecko-buffer))
  (with-handle (handle buffer)
    (call* :buffer-inspector :buffer handle)))

(defun buffer-command (buffer command)
  "Run the Firefox command COMMAND, such as \"cmd_copy\", in BUFFER."
  (with-handle (handle buffer)
    (call* :buffer-command :buffer handle :command command)))

(defmethod ffi-buffer-copy ((buffer gecko-buffer) &optional (text nil text-provided-p))
  (declare (ignore text))
  (if text-provided-p
      (call-next-method)
      (let ((selection (nyxt::buffer-selection-text buffer)))
        (buffer-command buffer "cmd_copy")
        selection)))

(defmethod ffi-buffer-paste ((buffer gecko-buffer) &optional (text nil text-provided-p))
  (if text-provided-p
      (call-next-method)
      (progn
        (buffer-command buffer "cmd_paste")
        text)))

(defmethod ffi-buffer-cut ((buffer gecko-buffer))
  (let ((selection (nyxt::buffer-selection-text buffer)))
    (buffer-command buffer "cmd_cut")
    selection))

(defmethod ffi-buffer-select-all ((buffer gecko-buffer))
  (buffer-command buffer "cmd_selectAll"))

(defmethod ffi-buffer-undo ((buffer gecko-buffer))
  (buffer-command buffer "cmd_undo"))

(defmethod ffi-buffer-redo ((buffer gecko-buffer))
  (buffer-command buffer "cmd_redo"))

;;; User styles and scripts

(defvar *next-style-id* 0
  "The number used in the element identifier of the next user style.")

(define-class gecko-user-style ()
  ((element-id
    (format nil "nyxt-user-style-~a" (incf *next-style-id*))
    :type string
    :export nil
    :documentation "The identifier of the style element of this style in pages."))
  (:export-class-name-p t)
  (:export-accessor-names-p t)
  (:documentation "A user style sheet. It is inserted into pages after they are loaded."))

(define-class gecko-user-script ()
  ()
  (:export-class-name-p t)
  (:export-accessor-names-p t)
  (:documentation "A user script. It is run in the page world after pages are loaded."))

(defun insert-style (buffer style)
  "Insert the code of STYLE into the page of BUFFER."
  (when-let ((code (nyxt/mode/user-script:code style)))
    (ffi-buffer-evaluate-javascript-async
     buffer
     (format nil "(function(){var e=document.getElementById(~a);if(!e){e=document.createElement('style');e.id=~:*~a;(document.head||document.documentElement).appendChild(e);}e.textContent=~a;})();"
             (cl-json:encode-json-to-string (element-id style))
             (cl-json:encode-json-to-string code)))))

(defmethod ffi-buffer-add-user-style ((buffer gecko-buffer) (style gecko-user-style))
  (pushnew style (user-styles buffer))
  (insert-style buffer style)
  style)

(defmethod ffi-buffer-remove-user-style ((buffer gecko-buffer) (style gecko-user-style))
  (alex:deletef (user-styles buffer) style)
  (ffi-buffer-evaluate-javascript-async
   buffer
   (format nil "(function(){var e=document.getElementById(~a);if(e){e.remove();}})();"
           (cl-json:encode-json-to-string (element-id style)))))

(defun user-script-body (script)
  "Return the code of SCRIPT wrapped in a function.
The function only runs the code if the URL of the page matches an include
pattern of SCRIPT and no exclude pattern. If SCRIPT has no include patterns,
all HTTP and HTTPS URLs match."
  (let ((include (or (nyxt/mode/user-script:include script)
                     '("http://*/*" "https://*/*")))
        (exclude (nyxt/mode/user-script:exclude script))
        (code (nyxt/mode/user-script:code script)))
    (format nil "(function(){
var href = location.href;
var include = ~a;
var exclude = ~a;
function match(pattern) {
  var source = '^';
  for (var i = 0; i < pattern.length; i++) {
    var c = pattern.charAt(i);
    if (c === '*') source += '.*';
    else if ('\\\\.^$+?()[]{}|'.indexOf(c) >= 0) source += '\\\\' + c;
    else source += c;
  }
  return new RegExp(source + '$').test(href);
}
if (include.length && !include.some(match)) return;
if (exclude.some(match)) return;
~a
})();"
            (cl-json:encode-json-to-string include)
            (if exclude
                (cl-json:encode-json-to-string exclude)
                "[]")
            code)))

(defmethod ffi-buffer-add-user-script ((buffer gecko-buffer) (script gecko-user-script))
  (if (nyxt/mode/user-script:code script)
      (pushnew script (user-scripts buffer))
      (echo-warning "User script ~a is empty." script))
  script)

(defmethod ffi-buffer-remove-user-script ((buffer gecko-buffer) (script gecko-user-script))
  (alex:deletef (user-scripts buffer) script))

(defmethod on-signal-load-finished :after ((buffer gecko-buffer) url title)
  (declare (ignore url title))
  (dolist (style (reverse (user-styles buffer)))
    (insert-style buffer style))
  (dolist (script (reverse (user-scripts buffer)))
    (ffi-buffer-evaluate-javascript-async buffer (user-script-body script))))

;;; Downloads

(define-class gecko-download ()
  ((remote-id
    nil
    :type t
    :documentation "The identifier of the download in the bridge."))
  (:export-class-name-p t)
  (:export-accessor-names-p t)
  (:documentation "The download class of the Gecko renderer."))

(defun download-status-keyword (state)
  "Return the Nyxt download status that corresponds to STATE.
STATE is the state of a download in the bridge."
  (match state
    ("completed" :finished)
    ("progressing" :loading)
    ("cancelled" :canceled)
    ("interrupted" :failed)))

(defun update-download (message)
  "Update the Nyxt download described by MESSAGE, a download event.
Make the download if it does not exist yet."
  (when *browser*
    (let* ((id (field message "id"))
           (download (find id (downloads *browser*)
                           :key (lambda (download)
                                  (and (typep download 'gecko-download)
                                       (remote-id download)))
                           :test #'equal)))
      (unless download
        (setf download (make-instance 'nyxt/mode/download:download
                                      :remote-id id
                                      :url (safe-uri (field message "url"))))
        (push download (downloads *browser*))
        (setf (nyxt/mode/download::cancel-function download)
              (lambda () (call* :download-cancel :id id))))
      (setf (url download) (safe-uri (field message "url"))
            (nyxt/mode/download:bytes-downloaded download) (or (field message "received") 0)
            (nyxt/mode/download:completion-percentage download)
            (float (or (field message "percent") 0) 1.0)
            (nyxt/mode/download:destination-path download)
            (uiop:parse-native-namestring (or (field message "path") ""))
            (nyxt/mode/download:status download)
            (download-status-keyword (field message "state"))))))

;;; Windows

(define-class gecko-window ()
  ((handle
    nil
    :type (or null string)
    :export nil
    :documentation "The handle of the Firefox window in the bridge.")
   (prompt-view
    nil
    :type (or null string)
    :export nil
    :documentation "The handle of the browser element that shows the prompts of this window.")
   (shown-p
    nil
    :type boolean
    :export nil
    :documentation "Whether the window has shown a buffer."))
  (:export-class-name-p t)
  (:export-accessor-names-p t)
  (:metaclass user-class)
  (:documentation "The window class of the Gecko renderer."))

(defmethod initialize-instance :after ((window gecko-window) &key)
  (let ((handle (or (shiftf *adopted-window* nil)
                    (call :window-make))))
    (setf (handle window) handle
          (gethash handle *windows*) window)
    (make-view (status-buffer window) window "status")
    (make-view (message-buffer window) window "message")
    (let ((view (format nil "p~a" handle)))
      (call :buffer-make :kind "prompt" :window handle :handle view)
      (setf (prompt-view window) view
            (gethash view *buffers*) window))))

(defmethod ffi-window-delete ((window gecko-window))
  (with-handle (handle window)
    (setf (handle window) nil)
    (remhash handle *windows*)
    (remhash (prompt-view window) *buffers*)
    ;; The views of the panels are closed with the window. A panel that is
    ;; shown again gets a new view.
    (dolist (view (list* (status-buffer window) (message-buffer window)
                         (remove-if-not #'panel-buffer-p (nyxt::panel-buffers window))))
      (when-let ((view-handle (handle view)))
        (setf (handle view) nil)
        (remhash view-handle *buffers*)))
    (call* :window-delete :window handle)))

(defmethod ffi-window-set-buffer ((window gecko-window) (buffer gecko-buffer) &key (focus t))
  (with-handle (handle window)
    (when-let ((buffer-handle (ensure-handle buffer)))
      (call* :window-set-buffer
             :window handle
             :buffer buffer-handle
             :focus (if focus t :false))))
  (unless (shown-p window)
    (setf (shown-p window) t)
    (nyxt::print-status (status-buffer window))
    (ffi-print-message (message-buffer window) "Ready."))
  buffer)

(defmethod ffi-window-to-foreground ((window gecko-window))
  (with-handle (handle window)
    (call* :window-raise :window handle))
  (call-next-method))

(defmethod ffi-window-title ((window gecko-window))
  (with-handle (handle window "")
    (or (call* :window-title :window handle) "")))

(defmethod (setf ffi-window-title) (title (window gecko-window))
  (with-handle (handle window)
    (call* :window-set-title :window handle :title title))
  title)

(defun window-size (window)
  "Return the size of WINDOW as a hash table that has the fields width and height."
  (with-handle (handle window)
    (call* :window-size :window handle)))

(defmethod ffi-height ((window gecko-window))
  (let ((size (window-size window)))
    (or (and size (field size "height")) 0)))

(defmethod ffi-width ((window gecko-window))
  (let ((size (window-size window)))
    (or (and size (field size "width")) 0)))

(defmethod ffi-window-fullscreen ((window gecko-window) &key &allow-other-keys)
  (with-handle (handle window)
    (call* :window-fullscreen :window handle :value t)))

(defmethod ffi-window-unfullscreen ((window gecko-window) &key &allow-other-keys)
  (with-handle (handle window)
    (call* :window-fullscreen :window handle :value :false)))

(defmethod ffi-window-maximize ((window gecko-window) &key &allow-other-keys)
  (with-handle (handle window)
    (call* :window-maximize :window handle :value t)))

(defmethod ffi-window-unmaximize ((window gecko-window) &key &allow-other-keys)
  (with-handle (handle window)
    (call* :window-maximize :window handle :value :false)))

(defun arrange-panels (window)
  "Put the shown panels of WINDOW in the order of the panels of Nyxt.
The panels on the left go from the edge of WINDOW to the page. The panels on
the right go from the page to the edge of WINDOW."
  (with-handle (window-handle window)
    (let ((row (remove-if-not (lambda (panel)
                                (and (nyxt::visible-p panel) (handle panel)))
                              (nyxt::panel-visual-row (nyxt::panel-buffers window)))))
      (flet ((handles (side)
               (coerce (mapcar #'handle
                               (remove side row :key #'nyxt::side :test-not #'eq))
                       'vector)))
        (call* :panels-arrange
               :window window-handle
               :left (handles :left)
               :right (handles :right))))))

(defmethod ffi-add-panel-buffer ((window gecko-window) (buffer gecko-buffer) side width)
  (declare (ignore side))
  (with-page (handle buffer)
    (call* :panel-show :buffer handle :width width)
    (arrange-panels window))
  buffer)

(defmethod ffi-remove-panel-buffer ((window gecko-window) (buffer gecko-buffer))
  (with-handle (handle buffer)
    (call* :panel-hide :buffer handle))
  buffer)

;;; Input

(defun translate-code-string (code-string)
  "Return the Nyxt name of the key with the DOM code CODE-STRING.
Return NIL for modifier keys."
  (match code-string
    ((or "ControlLeft" "ControlRight"
         "ShiftLeft" "ShiftRight"
         "MetaLeft" "MetaRight"
         "AltLeft" "AltRight"
         "OSLeft" "OSRight"
         "CapsLock" "NumLock" "ScrollLock")
     nil)
    ("Minus" "hyphen")
    ("Equal" "=")
    ("Space" "space")
    ((or "Enter" "NumpadEnter") "return")
    ("Escape" "escape")
    ("Tab" "tab")
    ("Comma" ",")
    ("Period" ".")
    ("Slash" "/")
    ("Semicolon" ";")
    ("Quote" "'")
    ("BracketLeft" "[")
    ("BracketRight" "]")
    ("Backslash" "\\")
    ("Backquote" "`")
    ("Backspace" "backspace")
    ("Delete" "delete")
    ("ArrowUp" "up")
    ("ArrowDown" "down")
    ("ArrowRight" "right")
    ("ArrowLeft" "left")
    ("PageUp" "pageup")
    ("PageDown" "pagedown")
    ("Home" "home")
    ("End" "end")
    ("Insert" "insert")
    ((simple-string #\K #\e #\y key-value) (string-downcase (string key-value)))
    ((simple-string #\D #\i #\g #\i #\t digit-value) (string digit-value))
    ((simple-string #\N #\u #\m #\p #\a #\d digit-value) (string digit-value))
    (_ (string-downcase code-string))))

(defun message-key-string (message)
  "Return the Nyxt name of the key of MESSAGE, a key request, or NIL."
  (let ((code (field message "code"))
        (key (field message "key")))
    (if (and (stringp code)
             (plusp (length code))
             (string/= code "Unidentified"))
        (translate-code-string code)
        (when (and (stringp key) (= (length key) 1))
          (string-downcase key)))))

(defun message-modifiers (buffer message)
  "Return the Nyxt modifiers of MESSAGE, an input request to BUFFER."
  (loop for (modifier name) on (modifier-plist buffer) by #'cddr
        when (field message (string-downcase (symbol-name modifier)))
          collect name))

(defun key-press (buffer message)
  "Handle the key request MESSAGE in BUFFER.
Return non-nil if Nyxt consumed the key."
  (when-let ((key-string (message-key-string message)))
    (dispatch-key-press buffer message
                        (keymaps:make-key :value key-string
                                          :modifiers (message-modifiers buffer message)
                                          :status :pressed))))

(defun button-press (buffer message)
  "Handle the button request MESSAGE in BUFFER.
Return non-nil if Nyxt consumed the button press."
  (dispatch-pointer-press buffer message
                          (keymaps:make-key :value (format nil "button~a"
                                                           (field message "button"))
                                            :modifiers (message-modifiers buffer message)
                                            :status :pressed)))

(defun scroll (buffer message)
  "Handle the scroll request MESSAGE in BUFFER.
Return non-nil if Nyxt consumed the scroll."
  (alex:appendf (key-stack buffer)
                (list (keymaps:make-key :value (format nil "button~a"
                                                       (field message "button"))
                                        :modifiers (message-modifiers buffer message)
                                        :status :pressed)))
  (dispatch-input-event message buffer))

(defun handle-input (message)
  "Return non-nil if Nyxt consumed the input request MESSAGE."
  (when-let ((buffer (handle-buffer (field message "buffer"))))
    (match (field message "op")
      ("key" (key-press buffer message))
      ("button" (button-press buffer message))
      ("scroll" (scroll buffer message))
      (_ nil))))

(defvar *recent-inputs* '()
  "A list of the last input requests from Firefox, newest first.
Each element is a list of the time of the answer, the request and T if Nyxt
consumed the input. The list is kept for debugging.")

(defvar *recent-inputs-limit* 32
  "The number of input requests kept in `*recent-inputs*'.")

(defun handle-inputs (connection)
  "Answer the input requests from Firefox over CONNECTION until the connection
is closed."
  (loop for message = (lparallel.queue:pop-queue *inputs*)
        until (eq message :stop)
        do (let ((consumed (handler-case (handle-input message)
                             (error (condition)
                               (log:warn "Input error: ~a" condition)
                               nil))))
             (answer connection (field message "id") (if consumed t :false))
             (push (list (time:now) message (and consumed t)) *recent-inputs*)
             (when (> (length *recent-inputs*) *recent-inputs-limit*)
               (setf *recent-inputs* (subseq *recent-inputs* 0 *recent-inputs-limit*))))))

;;; Events

(defmacro buffer-thread (name buffer &body body)
  "Run BODY in a new thread named NAME.
BODY only runs if BUFFER still has a handle and is not dead."
  `(run-thread ,name
     (when (and (handle ,buffer)
                (not (nyxt::dead-buffer-p ,buffer)))
       ,@body)))

(defun event-buffer (message)
  "Return the web buffer associated with the buffer handle of MESSAGE, or NIL."
  (let ((buffer (handle-buffer (field message "buffer"))))
    (when (web-buffer-p buffer)
      buffer)))

(defun on-hover (buffer url)
  "Show URL, the link under the pointer in BUFFER, in the message buffer.
Store URL in the `url-at-point' slot of BUFFER."
  (run-thread "hover"
    (if (uiop:emptyp url)
        (progn
          (when-let ((window (window buffer)))
            (nyxt::print-message "" window))
          (setf (url-at-point buffer) (quri:uri "")))
        (progn
          (when-let ((window (window buffer)))
            (print-url-message url window))
          (setf (url-at-point buffer) (safe-uri url))))))

(defun adopt-tab (handle url)
  "Make a Nyxt buffer for the Firefox tab HANDLE and return the buffer.
URL is the address that the tab shows. It is not loaded again."
  (let ((*adopted-buffer* handle))
    (make-buffer :url (safe-uri url) :load-url-p nil)))

(defun on-window-open (message)
  "Make a Nyxt window for the Firefox window described by MESSAGE.
MESSAGE is a window-open event. Make buffers for the tabs of that window and
show the first buffer."
  (let* ((window (let ((*adopted-window* (field message "window")))
                   (window-make *browser*)))
         (buffers (map 'list (lambda (entry)
                               (adopt-tab (field entry "buffer") (field entry "url")))
                       (or (field message "buffers") #()))))
    (when buffers
      (ffi-window-set-buffer window (first buffers)))))

(defun handle-event (message)
  "Handle MESSAGE, an event sent by Firefox."
  (let ((name (field message "event")))
    (alex:switch (name :test #'equal)
      ("load-started"
       (when-let ((buffer (event-buffer message)))
         (setf (nyxt::status buffer) :loading)
         (let ((url (safe-uri (field message "url"))))
           (buffer-thread "load-started" buffer
             (on-signal-load-started buffer url)))))
      ("url-changed"
       (when-let ((buffer (event-buffer message)))
         (let ((url (safe-uri (field message "url"))))
           (buffer-thread "notify-uri" buffer
             (setf (url buffer) url)
             (on-signal-notify-uri buffer url)))))
      ("load-finished"
       (when-let ((buffer (event-buffer message)))
         (setf (nyxt::status buffer) :finished)
         (let ((url (safe-uri (field message "url")))
               (title (or (field message "title") "")))
           (buffer-thread "load-finished" buffer
             (setf (url buffer) url)
             (on-signal-load-finished buffer url title)))))
      ("load-failed"
       (when-let ((buffer (event-buffer message)))
         (setf (nyxt::status buffer) :failed)
         (let ((url (safe-uri (field message "url"))))
           (buffer-thread "load-failed" buffer
             (on-signal-load-failed buffer url)))))
      ("title-changed"
       (when-let ((buffer (event-buffer message)))
         (let ((title (or (field message "title") "")))
           (buffer-thread "notify-title" buffer
             (on-signal-notify-title buffer title)))))
      ("focus"
       (when-let ((buffer (handle-buffer (field message "buffer"))))
         (on-signal-focus buffer)))
      ("hover"
       (when-let ((buffer (event-buffer message)))
         (on-hover buffer (or (field message "url") ""))))
      ("tab-open"
       (let ((buffer (adopt-tab (field message "buffer") (field message "url"))))
         (unless (field message "background")
           (run-thread "tab-open"
             (set-current-buffer buffer)))))
      ("tab-selected"
       (when-let ((buffer (event-buffer message)))
         (run-thread "tab-selected"
           (set-current-buffer buffer))))
      ("tab-closed"
       (when-let ((buffer (handle-buffer (field message "buffer"))))
         (remhash (field message "buffer") *buffers*)
         (setf (handle buffer) nil)
         (run-thread "tab-closed"
           (ffi-buffer-delete buffer))))
      ("window-open"
       (on-window-open message))
      ("window-close-request"
       (when-let ((window (gethash (field message "window") *windows*)))
         (run-thread "window-close"
           (ffi-window-delete window))))
      ("window-closed"
       (when-let ((window (gethash (field message "window") *windows*)))
         (run-thread "window-closed"
           (ffi-window-delete window))))
      ("download"
       (update-download message))
      (t
       (log:debug "Unknown event from Firefox: ~a" name)))))

(defun handle-events ()
  "Handle the events from Firefox in order until the connection is closed."
  (loop for message = (lparallel.queue:pop-queue *events*)
        until (eq message :stop)
        do (handler-case (handle-event message)
             (error (condition)
               (log:warn "Error in the Firefox event ~a: ~a"
                         (field message "event") condition)))))
