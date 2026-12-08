# The AIDE 2 client for Qt programs, as a static library a host adds with
# add_subdirectory. It builds with Qt 5.15 or Qt 6: set SOFTMAX_AIDE_QT_MAJOR
# to the one the host uses, or leave it unset to take Qt 6 when it is found.

cmake_minimum_required(VERSION 3.16)
project(softmax_aide_qt LANGUAGES CXX)

set(SOFTMAX_AIDE_QT_MAJOR "" CACHE STRING "The Qt major version to build against: 5 or 6")
if(NOT SOFTMAX_AIDE_QT_MAJOR)
	find_package(Qt6 QUIET COMPONENTS Core)
	if(Qt6_FOUND)
		set(SOFTMAX_AIDE_QT_MAJOR 6)
	else()
		set(SOFTMAX_AIDE_QT_MAJOR 5)
	endif()
endif()
set(_qt Qt${SOFTMAX_AIDE_QT_MAJOR})
find_package(${_qt} REQUIRED COMPONENTS Core Network WebSockets)

add_library(softmax_aide STATIC
	include/softmax_aide/Aide.h
	include/softmax_aide/SignIn.h
	include/softmax_aide/Workspaces.h
	src/Aide.cpp
	src/AideChat.cpp
	src/Aide_p.h
	src/SignIn.cpp
	src/Workspaces.cpp
)
set_target_properties(softmax_aide PROPERTIES AUTOMOC ON POSITION_INDEPENDENT_CODE ON)
target_compile_features(softmax_aide PUBLIC cxx_std_17)
target_include_directories(softmax_aide PUBLIC include)
target_link_libraries(softmax_aide PUBLIC ${_qt}::Core ${_qt}::Network ${_qt}::WebSockets)

# The tests build only when this is the top project, not inside a host.
if(CMAKE_SOURCE_DIR STREQUAL CMAKE_CURRENT_SOURCE_DIR)
	enable_testing()
	foreach(test test_workspaces test_cogent_peer test_client test_sign_in)
		add_executable(${test} tests/${test}.cpp)
		target_link_libraries(${test} PRIVATE softmax_aide)
		target_compile_definitions(${test} PRIVATE SDK_ROOT="${CMAKE_CURRENT_SOURCE_DIR}/..")
		add_test(NAME ${test} COMMAND ${test})
		set_tests_properties(${test} PROPERTIES TIMEOUT 180)
	endforeach()
endif()
